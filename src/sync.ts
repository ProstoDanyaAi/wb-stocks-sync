import fs from "node:fs"

import { csvContentHash } from "./csv-hash.js"
import { config } from "./config.js"
import { readStocksCsv } from "./csv.js"
import {
  cancelPendingQueue,
  hideChangesInUi,
  showChangesInUi,
  createRun,
  finalizeRunAfterClear,
  enqueueItems,
  getAllMappings,
  getChrtId,
  getDb,
  getMeta,
  pickNextPending,
  pickNextPendingBatch,
  markQueueItem,
  setMeta,
  upsertMappings,
} from "./db.js"
import { applyCsvToStockState, buildWatermarkPass } from "./stock-import.js"
import {
  fetchAllBarcodeMappings,
  putStockAmount,
  putStockBatch,
} from "./wb-client.js"

export function setBulkBatchSize(batchSize: number) {
  const size = Math.min(1000, Math.max(1, Math.floor(batchSize)))
  setMeta("bulk_batch_size", String(size))
}

export function getBulkBatchSize(): number {
  const raw = getMeta("bulk_batch_size")
  const n = raw ? Number.parseInt(raw, 10) : 100
  if (!Number.isFinite(n)) return 100
  return Math.min(1000, Math.max(1, n))
}

let running = true
let passInFlight = false
let pendingPassAfterBusy = false
let lastCsvHash: string | null = null
let uploadPaused = false

export function isUploadPaused(): boolean {
  return uploadPaused || getMeta("upload_paused") === "1"
}

export function setUploadPaused(paused: boolean) {
  uploadPaused = paused
  setMeta("upload_paused", paused ? "1" : "0")
  if (paused) {
    setMeta("upload_paused_at", new Date().toISOString())
  } else {
    getDb().prepare(`DELETE FROM meta WHERE key = 'upload_paused_at'`).run()
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

async function ensureMappings() {
  const count = (
    getDb().prepare(`SELECT COUNT(*) AS c FROM barcode_mapping`).get() as {
      c: number
    }
  ).c
  if (count > 0) return

  for (;;) {
    try {
      upsertMappings(await fetchAllBarcodeMappings())
      setMeta("mapping_refreshed_at", new Date().toISOString())
      return
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "mapping refresh failed"
      console.error("[sync] mapping refresh failed", error)
      setMeta("last_error", message)
      await sleep(5000)
    }
  }
}

async function refreshUnknownBarcode(barcode: string) {
  upsertMappings(await fetchAllBarcodeMappings())
  setMeta("mapping_refreshed_at", new Date().toISOString())
  return getChrtId(barcode)
}

type CsvSnapshot = {
  csv: ReturnType<typeof readStocksCsv>
  hash: string | null
  contentUnchanged: boolean
}

async function touchCsvRead(): Promise<CsvSnapshot> {
  await ensureMappings()
  const csv = readStocksCsv(config.stocksCsvPath)
  setMeta("last_file_read_at", new Date().toISOString())
  const hash = csvContentHash(config.stocksCsvPath)
  const prevHash = getMeta("last_csv_hash")
  const contentUnchanged =
    csv.mode === "normal" && hash !== null && hash === prevHash
  return { csv, hash, contentUnchanged }
}

async function applyCsvPass(force: boolean, snap: CsvSnapshot) {
  const uploadBlocked = isUploadPaused() && !force
  if (snap.contentUnchanged && !force) return

  if (uploadBlocked) {
    if (!snap.contentUnchanged) {
      setMeta("csv_changed_while_paused", "1")
    }
    return
  }

  getDb().prepare(`DELETE FROM meta WHERE key = 'csv_changed_while_paused'`).run()

  let touchedBarcodes: Set<string> | undefined
  if (snap.contentUnchanged && force) {
    touchedBarcodes = new Set()
  } else {
    if (snap.hash) setMeta("last_csv_hash", snap.hash)
    const imported = applyCsvToStockState(snap.csv)
    touchedBarcodes = imported.touchedBarcodes
  }

  const plan = buildWatermarkPass(
    snap.csv,
    getChrtId,
    getAllMappings(),
    touchedBarcodes,
  )
  if (plan.mode === "noop") return

  const notes =
    snap.csv.mode === "missing"
      ? "Файл не найден — обнуляем все позиции"
      : snap.csv.mode === "empty"
        ? "Файл пуст — обнуляем все позиции"
        : plan.mode === "incremental"
          ? `Инкремент: ${plan.queue.length} позиций (watermark)`
          : undefined

  showChangesInUi()
  const runId = createRun(snap.csv.mode, notes)
  cancelPendingQueue()
  enqueueItems(runId, plan.queue)
  setMeta("last_pass_started_at", new Date().toISOString())
  if (plan.maxUpdatedAt) setMeta("last_batch_high_water", plan.maxUpdatedAt)
}

export async function runFilePass(force = false) {
  const snap = await touchCsvRead()
  await applyCsvPass(force, snap)
}

async function periodicCsvPoll() {
  try {
    const snap = await touchCsvRead()
    if (snap.contentUnchanged) return
    if (isUploadPaused()) {
      setMeta("csv_changed_while_paused", "1")
      return
    }
    if (passInFlight) {
      pendingPassAfterBusy = true
      return
    }
    passInFlight = true
    try {
      await applyCsvPass(false, snap)
    } finally {
      passInFlight = false
      drainPendingPass()
    }
  } catch (error) {
    console.error("[sync] periodic csv poll failed", error)
  }
}

function drainPendingPass() {
  if (!pendingPassAfterBusy || passInFlight) return
  pendingPassAfterBusy = false
  void periodicCsvPoll()
}

type QueueRow = {
  id: number
  run_id: number
  barcode: string
  chrt_id: number | null
  amount: number
  status: string
  attempts: number
  last_error: string | null
}

async function resolveChrtId(item: QueueRow): Promise<number | null> {
  let chrtId = item.chrt_id
  if (chrtId) return chrtId
  chrtId = await refreshUnknownBarcode(item.barcode)
  if (!chrtId) {
    markQueueItem(item.id, {
      status: "skipped",
      attempts: item.attempts + 1,
      last_error: "SKU не найден в карточках WB",
    })
    return null
  }
  getDb()
    .prepare(`UPDATE sync_queue SET chrt_id = ? WHERE id = ?`)
    .run(chrtId, item.id)
  return chrtId
}

async function processBatch() {
  if (isUploadPaused()) return false

  const batchSize = getBulkBatchSize()
  const batch = pickNextPendingBatch(batchSize)
  if (!batch.length) return false

  const resolved: Array<{
    id: number
    chrtId: number
    amount: number
    barcode: string
    attempts: number
  }> = []

  for (const item of batch) {
    const chrtId = await resolveChrtId(item as QueueRow)
    if (!chrtId) continue
    resolved.push({
      id: item.id,
      chrtId,
      amount: item.amount,
      barcode: item.barcode,
      attempts: item.attempts,
    })
  }

  if (!resolved.length) return true

  for (;;) {
    if (!running || isUploadPaused()) return false
    const result = await putStockBatch(resolved)
    if (result.ok) {
      for (const row of resolved) {
        markQueueItem(row.id, {
          status: "success",
          attempts: row.attempts + 1,
          last_error: null,
          barcode: row.barcode,
          amount: row.amount,
        })
      }
      return true
    }

    let maxAttempts = 0
    for (const row of resolved) {
      const nextAttempts = row.attempts + 1
      maxAttempts = Math.max(maxAttempts, nextAttempts)
      row.attempts = nextAttempts
      markQueueItem(row.id, {
        attempts: nextAttempts,
        last_error: result.error,
      })
    }

    const wait = Math.max(
      result.retryAfterMs,
      config.minRequestGapMs,
      Math.min(maxAttempts * 2000, 60_000),
    )
    await sleep(wait)
  }
}

let bulkFlushInFlight = false

/** Пакетная заливка только по кнопке; воркер всегда по одному SKU. */
export async function runBulkUploadFlush(batchSize?: number) {
  if (!config.wbToken.trim()) {
    return { ok: false as const, reason: "no_token" as const }
  }
  if (bulkFlushInFlight) {
    return { ok: false as const, reason: "busy" as const }
  }
  if (isUploadPaused()) {
    return { ok: false as const, reason: "paused" as const }
  }
  if (batchSize !== undefined) {
    setBulkBatchSize(batchSize)
  }
  const pending = (
    getDb().prepare(`SELECT COUNT(*) AS c FROM sync_queue WHERE status = 'pending'`).get() as {
      c: number
    }
  ).c
  if (pending === 0) {
    return { ok: false as const, reason: "empty_queue" as const }
  }

  bulkFlushInFlight = true
  void (async () => {
    try {
      while (running && !isUploadPaused()) {
        const didWork = await processBatch()
        if (!didWork) break
        await sleep(config.minRequestGapMs)
      }
    } finally {
      bulkFlushInFlight = false
    }
  })()

  return {
    ok: true as const,
    message: `Пакетная заливка: до ${getBulkBatchSize()} SKU в одном PUT (только этот запуск).`,
  }
}

async function processOne() {
  if (isUploadPaused()) return false

  const item = pickNextPending()
  if (!item) return false

  const chrtId = await resolveChrtId(item as QueueRow)
  if (!chrtId) return true

  for (;;) {
    if (!running || isUploadPaused()) return false
    const result = await putStockAmount(chrtId, item.amount, item.barcode)
    if (result.ok) {
      markQueueItem(item.id, {
        status: "success",
        attempts: item.attempts + 1,
        last_error: null,
        barcode: item.barcode,
        amount: item.amount,
      })
      return true
    }

    markQueueItem(item.id, {
      attempts: item.attempts + 1,
      last_error: result.error,
    })

    const wait = Math.max(
      result.retryAfterMs,
      config.minRequestGapMs,
      Math.min(item.attempts * 2000, 60_000),
    )
    await sleep(wait)
  }
}

async function workerLoop() {
  while (running) {
    if (isUploadPaused()) {
      await sleep(500)
      continue
    }
    if (await processOne()) {
      await sleep(config.minRequestGapMs)
    } else {
      await sleep(300)
    }
  }
}

/** Один учебный проход для кнопки «Проверка» (бот сдачи). */
export async function runVerificationPass() {
  if (!config.wbToken.trim()) {
    return { ok: false as const, reason: "no_token" as const }
  }
  setUploadPaused(false)
  showChangesInUi()
  getDb()
    .prepare(`DELETE FROM meta WHERE key = 'csv_changed_while_paused'`)
    .run()
  startSync()
  await ensureMappings()
  const pass = await triggerFilePass(true)
  if (!pass.ok) return pass
  return {
    ok: true as const,
    message:
      "Проверка: CSV прочитан, очередь сформирована, воркер отправляет PUT по одному SKU.",
  }
}

export async function clearUpload() {
  cancelPendingQueue()
  finalizeRunAfterClear()
  hideChangesInUi()
  setUploadPaused(true)
  getDb()
    .prepare(
      `DELETE FROM meta WHERE key IN ('last_error', 'csv_changed_while_paused')`,
    )
    .run()
  return { ok: true as const, cleared: true, uploadPaused: true }
}

export async function triggerFilePass(force = false) {
  if (passInFlight) {
    if (force) pendingPassAfterBusy = true
    return { ok: false as const, reason: "busy" }
  }
  passInFlight = true
  try {
    if (force) setUploadPaused(false)
    await runFilePass(force)
    return { ok: true as const }
  } finally {
    passInFlight = false
    drainPendingPass()
  }
}

function watchCsvFile() {
  const file = config.stocksCsvPath
  const poll = () => {
    const hash = csvContentHash(file)
    if (!hash) return
    if (lastCsvHash === null) {
      lastCsvHash = hash
      return
    }
    if (hash !== lastCsvHash) {
      lastCsvHash = hash
      void (async () => {
        try {
          const snap = await touchCsvRead()
          if (isUploadPaused()) {
            if (!snap.contentUnchanged) {
              setMeta("csv_changed_while_paused", "1")
            }
            return
          }
          if (passInFlight) {
            pendingPassAfterBusy = true
            return
          }
          passInFlight = true
          try {
            await applyCsvPass(false, snap)
          } finally {
            passInFlight = false
            drainPendingPass()
          }
        } catch (e) {
          console.error("[sync] csv change pass failed", e)
        }
      })()
    }
  }

  lastCsvHash = csvContentHash(file)
  if (fs.existsSync(file)) {
    fs.watch(file, { persistent: true }, () => {
      setTimeout(poll, 300)
    })
  }

  setInterval(poll, 2000)
}

let syncLoopsStarted = false

export function isSyncRunning(): boolean {
  return syncLoopsStarted
}

export function startSync() {
  if (syncLoopsStarted) return
  if (!config.wbToken.trim()) {
    console.warn(
      "[sync] WB_TOKEN не задан — укажите в «Настройки» или .env.local, затем «Проверка»",
    )
    return
  }
  syncLoopsStarted = true
  setMeta("worker_started_at", new Date().toISOString())

  setInterval(() => {
    void periodicCsvPoll()
  }, config.syncIntervalMs)

  watchCsvFile()
  void workerLoop()
}

export async function kickoffInitialPass() {
  await ensureMappings()
  await triggerFilePass(false)
}

export function stopSync() {
  running = false
}