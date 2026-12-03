import { validateSettingsForm } from "./validation.js"

const panels = {
  1: document.getElementById("panel-summary"),
  3: document.getElementById("panel-failures"),
  4: document.getElementById("panel-logs"),
}

const fmt = (value) =>
  value ? new Date(value).toLocaleString("ru-RU") : "—"

let syncIntervalMs = 60_000
let countdownTimer = null
let pollUiTimer = null
let sortKey = "id"
let sortOrder = "asc"
let lastItemsJson = ""
let lastStatusJson = ""
let autoRefreshEnabled = true
let stabilizeTimer = null
let trackingStability = false
let countdownPullKey = ""
let lastSyncPullIso = ""

function setStep(step) {
  document.querySelectorAll(".step").forEach((el) => {
    el.classList.toggle("is-active", el.dataset.step === String(step))
  })
  Object.entries(panels).forEach(([key, panel]) => {
    panel.classList.toggle("is-hidden", Number(key) !== step)
  })
}

function bindStepNav(el) {
  el.addEventListener("click", (e) => {
    const step = el.dataset.step
    if (step) {
      e.preventDefault()
      setStep(Number(step))
    }
  })
}

document.querySelectorAll(".step").forEach(bindStepNav)
document.querySelectorAll(".footer-nav a[data-step]").forEach(bindStepNav)

function rowState(item) {
  if (item.change_kind === "deleted") {
    if (item.status === "success") return "deleted"
    return "deleted"
  }
  if (item.status === "success") return "done"
  if (item.status === "pending" && (item.attempts ?? 0) > 0) return "retry"
  if (item.status === "pending") return "pending"
  if (item.status === "skipped" || item.status === "failed") return "fail"
  return "pending"
}

const stateLabel = {
  pending: "меняется",
  done: "изменено",
  deleted: "удалено",
  retry: "повтор",
  fail: "ошибка",
}

function renderSummary(data) {
  scheduleSyncPull(data.lastFileReadAt)

  const statusJson = JSON.stringify(data)
  if (statusJson === lastStatusJson) return
  lastStatusJson = statusJson

  const run = data.latestRun
  document.getElementById("worker-pill").textContent = `Воркер ${fmt(data.workerStartedAt)}`
  const csvRead = document.getElementById("csv-read-at")
  const nextRead = fmt(data.lastFileReadAt)
  if (csvRead.textContent !== nextRead) {
    csvRead.textContent = nextRead
  }

  syncIntervalMs = data.syncIntervalMs ?? 60_000

  const bulkInput = document.getElementById("bulk-batch-size")
  if (bulkInput && data.bulkBatchSize) {
    bulkInput.value = String(data.bulkBatchSize)
  }

  document.getElementById("pass-started").textContent = fmt(
    data.lastPassStartedAt ?? run?.started_at,
  )
  const completed = data.lastCompletedPassAt ?? run?.completed_at
  document.getElementById("pass-completed").textContent = fmt(completed)

  const total = run?.total_queued ?? 0
  const success = run?.success_count ?? 0
  const pending = run?.pending_count ?? 0
  const failed = data.failureCount ?? 0

  document.getElementById("badge-ok").textContent = `успешно ${success}`
  document.getElementById("badge-wait").textContent = `в очереди ${pending}`
  document.getElementById("badge-fail").textContent = `не прошло ${failed}`

  const progressWrap = document.getElementById("progress-wrap")
  if (pending > 0 && total > 0) {
    progressWrap.hidden = false
    const done = success + failed + (run?.skipped_count ?? 0)
    const pct = Math.round((done / total) * 100)
    document.getElementById("progress-label").textContent = `Сделано ${done} / ${total}`
    document.getElementById("progress-pct").textContent = `${pct}%`
    document.getElementById("progress-fill").style.width = `${pct}%`
  } else {
    progressWrap.hidden = true
  }

  const err = data.lastError
  const statusLine = document.getElementById("status-line")
  if (err) {
    statusLine.textContent = `Ошибка: ${err}`
    statusLine.classList.add("is-error")
  } else if (!data.hasToken) {
    statusLine.textContent =
      "Укажите WB_TOKEN в «Настройки», сохраните и нажмите «Проверка»."
    statusLine.classList.add("is-error")
  } else if ((data.mappingCount ?? 0) === 0) {
    statusLine.textContent =
      "Нет справочника SKU — проверьте токен и URL API в «Настройки»."
    statusLine.classList.add("is-error")
  } else if (pending > 0) {
    statusLine.textContent = `Заливка в WB: в работе ${pending} позиций.`
    statusLine.classList.remove("is-error")
  } else if (data.csvChangedWhilePaused) {
    statusLine.textContent =
      "CSV изменился после «Очистить». Нажмите «Прочитать изменения в CSV»."
    statusLine.classList.remove("is-error")
  } else {
    statusLine.textContent = "Ожидание изменений CSV или следующего опроса."
    statusLine.classList.remove("is-error")
  }
}

function ensureUiPolling() {
  if (!pollUiTimer) {
    pollUiTimer = setInterval(() => void refresh(), 8_000)
  }
}

function scheduleSyncPull(lastReadIso) {
  if (countdownTimer) clearInterval(countdownTimer)
  const el = document.getElementById("csv-countdown")
  if (!lastReadIso) {
    el.textContent = "До след. опроса: —"
    return
  }
  if (lastSyncPullIso !== lastReadIso) {
    lastSyncPullIso = lastReadIso
    countdownPullKey = ""
  }
  const tick = () => {
    const last = new Date(lastReadIso).getTime()
    const next = last + syncIntervalMs
    const left = Math.max(0, next - Date.now())
    const sec = Math.ceil(left / 1000)
    if (left <= 0) {
      el.textContent = "До след. опроса: проверка…"
      const pullKey = `${lastReadIso}|${syncIntervalMs}`
      if (countdownPullKey === pullKey) return
      countdownPullKey = pullKey
      void refresh(true)
      return
    }
    el.textContent = `До след. опроса: ${sec} с`
  }
  tick()
  countdownTimer = setInterval(tick, 1000)
}

function wbNow(item) {
  if (item.status === "success") return String(item.amount)
  if (item.wb_synced_amount !== null && item.wb_synced_amount !== undefined) {
    return String(item.wb_synced_amount)
  }
  return "—"
}

function clearChangesTable() {
  lastItemsJson = ""
  const body = document.getElementById("changes-body")
  body.innerHTML = `<tr><td colspan="7" class="muted">Нет активного прохода или изменений</td></tr>`
}

function renderChanges(items) {
  const itemsJson = JSON.stringify(items)
  if (itemsJson === lastItemsJson) return
  lastItemsJson = itemsJson

  const body = document.getElementById("changes-body")
  if (!items.length) {
    clearChangesTable()
    return
  }

  body.innerHTML = items
    .map((item) => {
      const state = rowState(item)
      const label = stateLabel[state] ?? item.status
      const before =
        item.amount_before !== null && item.amount_before !== undefined
          ? item.amount_before
          : "—"
      return `<tr class="row-${state}">
        <td class="mono">${item.barcode}</td>
        <td>${before}</td>
        <td>${item.amount}</td>
        <td>${wbNow(item)}</td>
        <td>${label}${(item.attempts ?? 0) > 1 ? ` (${item.attempts})` : ""}</td>
        <td>${fmt(item.first_seen_at)}</td>
        <td>${fmt(item.stock_updated_at ?? item.queue_updated_at)}</td>
      </tr>`
    })
    .join("")
}

function bindSortHeaders() {
  document.querySelectorAll(".th-sort").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.sort
      if (!key) return
      if (sortKey === key) {
        sortOrder = sortOrder === "asc" ? "desc" : "asc"
      } else {
        sortKey = key
        sortOrder = "asc"
      }
      document.querySelectorAll(".th-sort").forEach((el) => {
        el.classList.toggle("is-active", el.dataset.sort === sortKey)
        el.dataset.order =
          el.dataset.sort === sortKey ? sortOrder : ""
      })
      void loadLists()
    })
  })
}

function rowCells(cells) {
  return `<tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`
}

async function loadLists() {
  const [itemsRes, failuresRes, logsRes] = await Promise.all([
    fetch(
      `/api/items?limit=500&sort=${encodeURIComponent(sortKey)}&order=${sortOrder}`,
    ),
    fetch("/api/failures?limit=50"),
    fetch("/api/logs?limit=20"),
  ])

  const items = (await itemsRes.json()).items ?? []
  const failures = (await failuresRes.json()).items ?? []
  const logs = (await logsRes.json()).items ?? []

  renderChanges(items)

  document.getElementById("failures-body").innerHTML =
    failures.length === 0
      ? rowCells(["—", "—", "ok", "—"])
      : failures
          .map((r) =>
            rowCells([
              r.barcode,
              r.amount,
              r.status,
              r.last_error ?? "—",
            ]),
          )
          .join("")

  document.getElementById("logs-list").innerHTML = logs
    .map(
      (log) => `
      <article class="log-item">
        <strong>${fmt(log.created_at)}</strong> · ${log.method} · HTTP ${log.status ?? "—"} · ${log.barcode ?? "—"}
        <pre>${log.request_body}\n---\n${log.response_body}${log.error ? `\n(error: ${log.error})` : ""}</pre>
      </article>`,
    )
    .join("")
}

function pauseAutoRefresh(reason) {
  autoRefreshEnabled = false
  if (pollUiTimer) {
    clearInterval(pollUiTimer)
    pollUiTimer = null
  }
  const hint = document.getElementById("auto-pause-hint")
  hint.classList.remove("is-hidden")
  hint.textContent =
    reason ?? "Автообновление отключено, ждём стабилизации данных…"
}

function resumeAutoRefresh() {
  autoRefreshEnabled = true
  trackingStability = false
  if (stabilizeTimer) {
    clearInterval(stabilizeTimer)
    stabilizeTimer = null
  }
  const hint = document.getElementById("auto-pause-hint")
  hint.classList.add("is-hidden")
  ensureUiPolling()
}

function beginStabilityWatch() {
  if (trackingStability) return
  trackingStability = true
  let stableRounds = 0
  let prevItems = ""

  if (stabilizeTimer) clearInterval(stabilizeTimer)

  stabilizeTimer = setInterval(() => {
    void (async () => {
      const res = await fetch("/api/status")
      if (!res.ok) return
      const data = await res.json()
      const pending = data.latestRun?.pending_count ?? 0

      const itemsRes = await fetch(
        `/api/items?limit=500&sort=${encodeURIComponent(sortKey)}&order=${sortOrder}`,
      )
      const items = itemsRes.ok ? ((await itemsRes.json()).items ?? []) : []
      const itemsJson = JSON.stringify(items)

      lastItemsJson = ""
      lastStatusJson = ""
      renderSummary(data)
      renderChanges(items)

      if (pending > 0) {
        stableRounds = 0
        prevItems = itemsJson
        return
      }

      if (itemsJson === prevItems) stableRounds++
      else {
        stableRounds = 0
        prevItems = itemsJson
      }

      if (stableRounds >= 2) {
        clearInterval(stabilizeTimer)
        stabilizeTimer = null
        trackingStability = false
        autoRefreshEnabled = true
        ensureUiPolling()
        const hint = document.getElementById("auto-pause-hint")
        if (data.uploadPaused) {
          hint.classList.remove("is-hidden")
          hint.textContent =
            "Заливка остановлена. Для новой — «Прочитать изменения в CSV»."
        } else {
          hint.classList.add("is-hidden")
        }
      }
    })()
  }, 2_000)
}

async function refresh(manual = false) {
  if (!manual && !autoRefreshEnabled && !trackingStability) return
  const res = await fetch("/api/status")
  if (!res.ok) return
  const data = await res.json()
  renderSummary(data)
  await loadLists()

  const pending = data.latestRun?.pending_count ?? 0
  if (pending > 0 && autoRefreshEnabled && !trackingStability) {
    pauseAutoRefresh("Идёт заливка — автообновление приостановлено до завершения.")
    beginStabilityWatch()
  }
}

function openClearConfirm() {
  const dialog = document.getElementById("confirm-clear-dialog")
  if (typeof dialog.showModal === "function") {
    dialog.showModal()
    return
  }
  if (window.confirm("Очистить заливку и таблицу изменений?")) {
    void clearUpload()
  }
}

async function clearUpload() {
  const btn = document.getElementById("clear-upload-btn")
  btn.disabled = true
  try {
    let res = await fetch("/api/clear-upload", { method: "POST" })
    if (!res.ok) res = await fetch("/api/clear-upload")
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    lastItemsJson = ""
    lastStatusJson = ""
    clearChangesTable()
    document.getElementById("badge-ok").textContent = "успешно 0"
    document.getElementById("badge-wait").textContent = "в очереди 0"
    document.getElementById("badge-fail").textContent = "не прошло 0"
    document.getElementById("progress-wrap").hidden = true
    const hint = document.getElementById("auto-pause-hint")
    hint.classList.remove("is-hidden")
    hint.textContent =
      "Очередь очищена. Для новой заливки — «Прочитать изменения в CSV»."
    autoRefreshEnabled = true
    ensureUiPolling()
    await refresh(true)
  } catch (e) {
    const statusLine = document.getElementById("status-line")
    statusLine.textContent = `Не удалось очистить: ${e instanceof Error ? e.message : "ошибка"}`
    statusLine.classList.add("is-error")
  } finally {
    btn.disabled = false
  }
}

async function triggerCsvNow() {
  const btn = document.getElementById("trigger-csv-btn")
  btn.disabled = true
  try {
    let res = await fetch("/api/trigger-sync?force=1", { method: "POST" })
    if (!res.ok) {
      res = await fetch("/api/trigger-sync?force=1")
    }
    lastItemsJson = ""
    lastStatusJson = ""
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    resumeAutoRefresh()
    await refresh(true)
  } catch (e) {
    const statusLine = document.getElementById("status-line")
    statusLine.textContent = `Не удалось запустить чтение: ${e instanceof Error ? e.message : "ошибка"}`
    statusLine.classList.add("is-error")
  } finally {
    btn.disabled = false
  }
}

document.getElementById("refresh-btn").addEventListener("click", () => {
  lastItemsJson = ""
  lastStatusJson = ""
  void refresh(true)
})
document.getElementById("trigger-csv-btn").addEventListener("click", () => void triggerCsvNow())
document.getElementById("clear-upload-btn").addEventListener("click", () => {
  openClearConfirm()
})

const confirmClearDialog = document.getElementById("confirm-clear-dialog")
document
  .getElementById("confirm-clear-cancel")
  .addEventListener("click", () => confirmClearDialog.close())
confirmClearDialog.addEventListener("cancel", (e) => {
  e.preventDefault()
  confirmClearDialog.close()
})
document.getElementById("confirm-clear-ok").addEventListener("click", () => {
  confirmClearDialog.close()
  void clearUpload()
})

const settingsDialog = document.getElementById("settings-dialog")

const SETTING_FIELDS = [
  ["wbToken", "sett-token", "sett-err-token"],
  ["marketplaceApi", "sett-market", "sett-err-market"],
  ["contentApi", "sett-content", "sett-err-content"],
  ["warehouseId", "sett-warehouse", "sett-err-warehouse"],
  ["stocksCsvPath", "sett-csv", "sett-err-csv"],
  ["syncIntervalMs", "sett-interval", "sett-err-interval"],
]

function clearSettingsErrors() {
  document.getElementById("settings-alert").classList.add("is-hidden")
  document.getElementById("settings-alert").textContent = ""
  for (const [, inputId, errId] of SETTING_FIELDS) {
    const input = document.getElementById(inputId)
    const err = document.getElementById(errId)
    input?.removeAttribute("aria-invalid")
    if (err) {
      err.hidden = true
      err.textContent = ""
    }
  }
}

function showSettingsErrors(errors) {
  const alert = document.getElementById("settings-alert")
  alert.classList.remove("is-hidden")
  alert.textContent =
    Object.keys(errors).length > 1
      ? "Исправьте поля с ошибками ниже."
      : Object.values(errors)[0]
  for (const [key, inputId, errId] of SETTING_FIELDS) {
    const msg = errors[key]
    const input = document.getElementById(inputId)
    const err = document.getElementById(errId)
    if (!msg) continue
    input?.setAttribute("aria-invalid", "true")
    if (err) {
      err.hidden = false
      err.textContent = msg
    }
  }
}

let settingsHasToken = false

async function loadSettingsForm() {
  clearSettingsErrors()
  const res = await fetch("/api/settings")
  if (!res.ok) return
  const s = await res.json()
  settingsHasToken = !!s.hasToken
  document.getElementById("sett-market").value = s.marketplaceApi ?? ""
  document.getElementById("sett-content").value = s.contentApi ?? ""
  document.getElementById("sett-warehouse").value = s.warehouseId ?? ""
  document.getElementById("sett-csv").value = s.stocksCsvPath ?? ""
  document.getElementById("sett-interval").value = s.syncIntervalMs ?? 60_000
  document.getElementById("sett-token").value = ""
  const hint = document.getElementById("sett-token-hint")
  hint.textContent = s.hasToken
    ? `Сейчас задан: ${s.tokenPreview || "••••"}`
    : "Токен не задан"
}

document.getElementById("settings-btn").addEventListener("click", () => {
  void loadSettingsForm().then(() => settingsDialog.showModal())
})
document.getElementById("settings-cancel").addEventListener("click", () => {
  settingsDialog.close()
})
document.getElementById("settings-form").addEventListener("submit", (e) => {
  e.preventDefault()
  void (async () => {
    clearSettingsErrors()
    const body = {
      marketplaceApi: document.getElementById("sett-market").value,
      contentApi: document.getElementById("sett-content").value,
      warehouseId: Number(document.getElementById("sett-warehouse").value),
      stocksCsvPath: document.getElementById("sett-csv").value,
      syncIntervalMs: Number(document.getElementById("sett-interval").value),
    }
    const token = document.getElementById("sett-token").value.trim()
    if (token) body.wbToken = token

    const clientErrors = validateSettingsForm(body, settingsHasToken)
    if (Object.keys(clientErrors).length) {
      showSettingsErrors(clientErrors)
      return
    }

    const saveBtn = document.getElementById("settings-save")
    saveBtn.disabled = true
    saveBtn.setAttribute("aria-busy", "true")
  try {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      if (data.fields) {
        showSettingsErrors(data.fields)
        return
      }
      document.getElementById("settings-alert").classList.remove("is-hidden")
      document.getElementById("settings-alert").textContent =
        data.error === "validation"
          ? "Проверьте поля настроек."
          : "Не удалось сохранить настройки."
      return
    }
    settingsDialog.close()
    lastStatusJson = ""
    const statusLine = document.getElementById("status-line")
    statusLine.textContent = data.message ?? "Настройки сохранены."
    statusLine.classList.remove("is-error")
    await refresh(true)
  } finally {
    saveBtn.disabled = false
    saveBtn.removeAttribute("aria-busy")
  }
  })()
})

async function runVerify() {
  const btn = document.getElementById("verify-btn")
  btn.disabled = true
  const statusLine = document.getElementById("status-line")
  try {
    let res = await fetch("/api/verify", { method: "POST" })
    if (!res.ok) res = await fetch("/api/verify")
    const data = await res.json()
    if (!res.ok) {
      const msg =
        data.reason === "no_token"
          ? "Сначала сохраните WB_TOKEN в «Настройки»."
          : data.reason === "busy"
            ? "Сервис занят, повторите через несколько секунд."
            : "Проверка не запустилась."
      statusLine.textContent = msg
      statusLine.classList.add("is-error")
      return
    }
    statusLine.textContent =
      data.message ?? "Проверка: один проход синхронизации запущен."
    statusLine.classList.remove("is-error")
    lastItemsJson = ""
    lastStatusJson = ""
    resumeAutoRefresh()
    await refresh(true)
  } catch (e) {
    statusLine.textContent = `Проверка: ${e instanceof Error ? e.message : "ошибка"}`
    statusLine.classList.add("is-error")
  } finally {
    btn.disabled = false
  }
}

document.getElementById("verify-btn").addEventListener("click", () => void runVerify())

async function runBulkUpload() {
  const btn = document.getElementById("upload-bulk-btn")
  const bulkBatchSize = Number(document.getElementById("bulk-batch-size").value)
  const statusLine = document.getElementById("status-line")
  btn.disabled = true
  btn.setAttribute("aria-busy", "true")
  try {
    const res = await fetch("/api/upload-bulk", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bulkBatchSize }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      const msg =
        data.reason === "empty_queue"
          ? "Очередь пуста — сначала прочитайте CSV."
          : data.reason === "paused"
            ? "Заливка на паузе после «Очистить»."
            : data.reason === "no_token"
              ? "Укажите токен в «Настройки»."
              : data.message ?? "Пакетная заливка не запущена."
      statusLine.textContent = msg
      statusLine.classList.add("is-error")
      return
    }
    statusLine.textContent =
      data.message ??
      "Пакетная заливка запущена (авто-режим остаётся по одному SKU)."
    statusLine.classList.remove("is-error")
    lastStatusJson = ""
    lastItemsJson = ""
    resumeAutoRefresh()
    beginStabilityWatch()
    await refresh(true)
  } finally {
    btn.disabled = false
    btn.removeAttribute("aria-busy")
  }
}

document
  .getElementById("upload-bulk-btn")
  .addEventListener("click", () => void runBulkUpload())

setStep(1)
bindSortHeaders()
void refresh(true)
ensureUiPolling()