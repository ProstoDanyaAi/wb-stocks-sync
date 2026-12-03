import fs from "node:fs"
import path from "node:path"

import Database from "better-sqlite3"

import { config } from "./config.js"
import type { FileMode } from "./csv.js"

export type QueueStatus =
  | "pending"
  | "success"
  | "failed"
  | "skipped"
  | "cancelled"

let db: Database.Database | null = null

export function closeDb() {
  if (db) {
    db.close()
    db = null
  }
}

export function getDb() {
  if (!db) {
    fs.mkdirSync(path.dirname(config.dbPath), { recursive: true })
    db = new Database(config.dbPath)
    db.pragma("journal_mode = WAL")
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS barcode_mapping (
        barcode TEXT PRIMARY KEY,
        chrt_id INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        file_mode TEXT NOT NULL,
        total_queued INTEGER NOT NULL DEFAULT 0,
        success_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        pending_count INTEGER NOT NULL DEFAULT 0,
        notes TEXT
      );
      CREATE TABLE IF NOT EXISTS sync_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL,
        barcode TEXT NOT NULL,
        chrt_id INTEGER,
        amount INTEGER NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_queue_status ON sync_queue(status);
      CREATE TABLE IF NOT EXISTS api_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        barcode TEXT,
        method TEXT NOT NULL,
        url TEXT NOT NULL,
        status INTEGER,
        request_body TEXT NOT NULL,
        response_body TEXT NOT NULL,
        error TEXT
      );
      CREATE TABLE IF NOT EXISTS stock_state (
        barcode TEXT PRIMARY KEY,
        amount INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        wb_synced_amount INTEGER,
        wb_synced_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_stock_state_updated ON stock_state(updated_at);
    `)
    ensureColumn(db, "sync_queue", "change_kind", "TEXT")
    ensureColumn(db, "sync_queue", "amount_before", "INTEGER")
    ensureColumn(db, "stock_state", "first_seen_at", "TEXT")
  }
  return db
}

function ensureColumn(
  database: Database.Database,
  table: string,
  column: string,
  type: string,
) {
  const cols = database.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string
  }>
  if (!cols.some((c) => c.name === column)) {
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  }
}

export function getMeta(key: string): string | null {
  const row = getDb().prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as
    | { value: string }
    | undefined
  return row?.value ?? null
}

export function setMeta(key: string, value: string) {
  getDb()
    .prepare(
      `INSERT INTO meta(key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, value)
}

export function upsertMappings(rows: Array<{ barcode: string; chrtId: number }>) {
  const stmt = getDb().prepare(
    `INSERT INTO barcode_mapping(barcode, chrt_id, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(barcode) DO UPDATE SET chrt_id = excluded.chrt_id, updated_at = excluded.updated_at`,
  )
  const now = new Date().toISOString()
  const tx = getDb().transaction((list: typeof rows) => {
    for (const r of list) stmt.run(r.barcode, r.chrtId, now)
  })
  tx(rows)
}

export function getChrtId(barcode: string): number | null {
  const row = getDb()
    .prepare(`SELECT chrt_id FROM barcode_mapping WHERE barcode = ?`)
    .get(barcode) as { chrt_id: number } | undefined
  return row?.chrt_id ?? null
}

export function getAllMappings() {
  return getDb()
    .prepare(`SELECT barcode, chrt_id FROM barcode_mapping ORDER BY barcode`)
    .all() as Array<{ barcode: string; chrt_id: number }>
}

export function createRun(fileMode: FileMode, notes?: string) {
  const startedAt = new Date().toISOString()
  const result = getDb()
    .prepare(
      `INSERT INTO sync_runs(started_at, file_mode, notes) VALUES (?, ?, ?)`,
    )
    .run(startedAt, fileMode, notes ?? null)
  return Number(result.lastInsertRowid)
}

export type ChangeKind = "change" | "deleted"

export function getBeforeAmount(barcode: string): number | null {
  const row = getDb()
    .prepare(
      `SELECT wb_synced_amount, amount FROM stock_state WHERE barcode = ?`,
    )
    .get(barcode) as { wb_synced_amount: number | null; amount: number } | undefined
  if (!row) return null
  if (row.wb_synced_amount !== null) return row.wb_synced_amount
  return row.amount
}

export function enqueueItems(
  runId: number,
  items: Array<{
    barcode: string
    chrtId: number | null
    amount: number
    changeKind: ChangeKind
    amountBefore?: number | null
  }>,
) {
  const now = new Date().toISOString()
  const stmt = getDb().prepare(
    `INSERT INTO sync_queue(run_id, barcode, chrt_id, amount, amount_before, status, updated_at, change_kind)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
  )
  const tx = getDb().transaction((list: typeof items) => {
    for (const item of list) {
      const before =
        item.amountBefore !== undefined
          ? item.amountBefore
          : getBeforeAmount(item.barcode)
      stmt.run(
        runId,
        item.barcode,
        item.chrtId,
        item.amount,
        before,
        now,
        item.changeKind,
      )
    }
  })
  tx(items)
  refreshRunCounts(runId)
}

function refreshRunCounts(runId: number) {
  const counts = getDb()
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success_count,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
         SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped_count,
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_count
       FROM sync_queue WHERE run_id = ?`,
    )
    .get(runId) as {
    total: number
    success_count: number
    failed_count: number
    skipped_count: number
    pending_count: number
  }

  const completedAt =
    counts.pending_count === 0 && counts.total > 0
      ? new Date().toISOString()
      : null

  if (completedAt && runId === getLatestRunId()) {
    setMeta("last_completed_pass_at", completedAt)
    const maxAt = maxUpdatedAtForSuccessfulRun(runId)
    if (maxAt) setStockWatermark(maxAt)
  }

  getDb()
    .prepare(
      `UPDATE sync_runs SET
         total_queued = ?,
         success_count = ?,
         failed_count = ?,
         skipped_count = ?,
         pending_count = ?,
         completed_at = COALESCE(?, completed_at)
       WHERE id = ?`,
    )
    .run(
      counts.total,
      counts.success_count,
      counts.failed_count,
      counts.skipped_count,
      counts.pending_count,
      completedAt,
      runId,
    )
}

export function getLatestRunId(): number | null {
  const row = getDb()
    .prepare(`SELECT id FROM sync_runs ORDER BY id DESC LIMIT 1`)
    .get() as { id: number } | undefined
  return row?.id ?? null
}

export function hideChangesInUi() {
  setMeta("changes_view_cleared", "1")
}

export function showChangesInUi() {
  getDb().prepare(`DELETE FROM meta WHERE key = 'changes_view_cleared'`).run()
}

export function isChangesViewCleared(): boolean {
  return getMeta("changes_view_cleared") === "1"
}

/** Run shown in UI: real pending queue, else latest pass with visible rows. */
export function getDisplayRunId(): number | null {
  if (isChangesViewCleared()) {
    const withPending = getDb()
      .prepare(
        `SELECT run_id AS id FROM sync_queue WHERE status = 'pending' ORDER BY run_id DESC LIMIT 1`,
      )
      .get() as { id: number } | undefined
    return withPending?.id ?? null
  }

  const withPending = getDb()
    .prepare(
      `SELECT run_id AS id FROM sync_queue WHERE status = 'pending' ORDER BY run_id DESC LIMIT 1`,
    )
    .get() as { id: number } | undefined
  if (withPending) return withPending.id

  const withItems = getDb()
    .prepare(
      `SELECT run_id AS id FROM sync_queue WHERE status != 'cancelled' ORDER BY run_id DESC LIMIT 1`,
    )
    .get() as { id: number } | undefined
  if (withItems) return withItems.id

  return getLatestRunId()
}

export function pickNextPendingBatch(limit: number) {
  return getDb()
    .prepare(
      `SELECT * FROM sync_queue WHERE status = 'pending' ORDER BY id LIMIT ?`,
    )
    .all(limit) as Array<{
    id: number
    run_id: number
    barcode: string
    chrt_id: number | null
    amount: number
    status: QueueStatus
    attempts: number
    last_error: string | null
  }>
}

export function pickNextPending() {
  return (
    (getDb()
      .prepare(
        `SELECT * FROM sync_queue WHERE status = 'pending' ORDER BY id LIMIT 1`,
      )
      .get() as
      | {
          id: number
          run_id: number
          barcode: string
          chrt_id: number | null
          amount: number
          status: QueueStatus
          attempts: number
          last_error: string | null
        }
      | undefined) ?? null
  )
}

export function markQueueItem(
  id: number,
  patch: {
    status?: QueueStatus
    attempts: number
    last_error?: string | null
    chrt_id?: number
    barcode?: string
    amount?: number
  },
) {
  const row = getDb()
    .prepare(`SELECT run_id FROM sync_queue WHERE id = ?`)
    .get(id) as { run_id: number }
  const now = new Date().toISOString()
  getDb()
    .prepare(
      `UPDATE sync_queue SET
         status = COALESCE(?, status),
         attempts = ?,
         last_error = ?,
         chrt_id = COALESCE(?, chrt_id),
         updated_at = ?
       WHERE id = ?`,
    )
    .run(
      patch.status ?? null,
      patch.attempts,
      patch.last_error ?? null,
      patch.chrt_id ?? null,
      now,
      id,
    )
  if (patch.status === "success" && patch.barcode !== undefined && patch.amount !== undefined) {
    markStockSynced(patch.barcode, patch.amount)
  }
  refreshRunCounts(row.run_id)
}

const EPOCH_WATERMARK = "1970-01-01T00:00:00.000Z"

export function getStockWatermark(): string {
  return getMeta("csv_watermark") ?? EPOCH_WATERMARK
}

export function setStockWatermark(value: string) {
  setMeta("csv_watermark", value)
}

export type StockStateRow = {
  barcode: string
  amount: number
  updated_at: string
  wb_synced_amount: number | null
  wb_synced_at: string | null
}

export function getStockAmount(barcode: string): number | null {
  const row = getDb()
    .prepare(`SELECT amount FROM stock_state WHERE barcode = ?`)
    .get(barcode) as { amount: number } | undefined
  return row?.amount ?? null
}

export function getStockRowUpdatedAt(barcode: string): string | null {
  const row = getDb()
    .prepare(`SELECT updated_at FROM stock_state WHERE barcode = ?`)
    .get(barcode) as { updated_at: string } | undefined
  return row?.updated_at ?? null
}

export function upsertStockFromCsv(
  barcode: string,
  amount: number,
  explicitUpdatedAt: string | null,
  fileMtime: string,
) {
  const prev = getStockAmount(barcode)
  let updatedAt = explicitUpdatedAt

  if (!updatedAt) {
    if (prev === null || prev !== amount) updatedAt = fileMtime
    else updatedAt = getStockRowUpdatedAt(barcode) ?? fileMtime
  }

  const now = new Date().toISOString()
  getDb()
    .prepare(
      `INSERT INTO stock_state(barcode, amount, updated_at, wb_synced_amount, wb_synced_at, first_seen_at)
       VALUES (?, ?, ?, NULL, NULL, ?)
       ON CONFLICT(barcode) DO UPDATE SET
         amount = excluded.amount,
         updated_at = excluded.updated_at`,
    )
    .run(barcode, amount, updatedAt, now)
}

export function markBarcodeRemovedFromCsv(barcode: string) {
  const now = new Date().toISOString()
  const existing = getDb()
    .prepare(`SELECT amount FROM stock_state WHERE barcode = ?`)
    .get(barcode) as { amount: number } | undefined
  if (existing) {
    getDb()
      .prepare(
        `UPDATE stock_state SET amount = 0, updated_at = ? WHERE barcode = ?`,
      )
      .run(now, barcode)
    return
  }
  const lastSuccess = getDb()
    .prepare(
      `SELECT amount FROM sync_queue
       WHERE barcode = ? AND status = 'success'
       ORDER BY id DESC LIMIT 1`,
    )
    .get(barcode) as { amount: number } | undefined
  const wbGuess = lastSuccess?.amount ?? null
  getDb()
    .prepare(
      `INSERT INTO stock_state(barcode, amount, updated_at, wb_synced_amount, wb_synced_at, first_seen_at)
       VALUES (?, 0, ?, ?, NULL, ?)`,
    )
    .run(barcode, now, wbGuess, now)
}

export function markMissingBarcodesAsDeleted(present: Set<string>): number {
  const prevRaw = getMeta("last_csv_barcodes")
  const prev: string[] = prevRaw ? (JSON.parse(prevRaw) as string[]) : []
  let count = 0

  for (const barcode of prev) {
    if (!present.has(barcode)) {
      markBarcodeRemovedFromCsv(barcode)
      count++
    }
  }

  const rows = getDb()
    .prepare(`SELECT barcode, amount FROM stock_state`)
    .all() as Array<{ barcode: string; amount: number }>
  const stmt = getDb().prepare(
    `UPDATE stock_state SET amount = 0, updated_at = ? WHERE barcode = ?`,
  )
  const now = new Date().toISOString()
  for (const row of rows) {
    if (!present.has(row.barcode) && row.amount !== 0) {
      stmt.run(now, row.barcode)
      count++
    }
  }
  return count
}

export function saveCsvBarcodeSnapshot(barcodes: string[]) {
  setMeta("last_csv_barcodes", JSON.stringify(barcodes))
}

export function resetStockStateForZeroPass(): number {
  const now = new Date().toISOString()
  const result = getDb()
    .prepare(
      `UPDATE stock_state SET amount = 0, updated_at = ?
       WHERE amount != 0`,
    )
    .run(now)
  return result.changes
}

export function getRowsAfterWatermark(watermark: string): StockStateRow[] {
  return getDb()
    .prepare(
      `SELECT barcode, amount, updated_at, wb_synced_amount, wb_synced_at
       FROM stock_state
       WHERE updated_at > ?
         AND (wb_synced_amount IS NULL OR wb_synced_amount != amount)
       ORDER BY updated_at ASC, barcode ASC`,
    )
    .all(watermark) as StockStateRow[]
}

export function markStockSynced(barcode: string, amount: number) {
  getDb()
    .prepare(
      `UPDATE stock_state SET wb_synced_amount = ?, wb_synced_at = ? WHERE barcode = ?`,
    )
    .run(amount, new Date().toISOString(), barcode)
}

export function maxUpdatedAtForSuccessfulRun(runId: number): string | null {
  const row = getDb()
    .prepare(
      `SELECT MAX(s.updated_at) AS max_updated
       FROM sync_queue q
       INNER JOIN stock_state s ON s.barcode = q.barcode
       WHERE q.run_id = ? AND q.status = 'success'`,
    )
    .get(runId) as { max_updated: string | null } | undefined
  return row?.max_updated ?? null
}

export function cancelPendingQueue() {
  const now = new Date().toISOString()
  const runIds = getDb()
    .prepare(
      `SELECT DISTINCT run_id FROM sync_queue WHERE status IN ('pending', 'failed')`,
    )
    .all() as Array<{ run_id: number }>
  getDb()
    .prepare(
      `UPDATE sync_queue SET status = 'cancelled', updated_at = ?
       WHERE status IN ('pending', 'failed')`,
    )
    .run(now)
  for (const { run_id } of runIds) {
    refreshRunCounts(run_id)
  }
}

export function finalizeRunAfterClear() {
  const runId = getLatestRunId()
  if (!runId) return
  refreshRunCounts(runId)
  const now = new Date().toISOString()
  getDb()
    .prepare(
      `UPDATE sync_runs SET
         completed_at = ?,
         notes = CASE
           WHEN notes IS NULL OR notes = '' THEN 'Очередь очищена'
           ELSE notes || ' · Очередь очищена'
         END
       WHERE id = ?`,
    )
    .run(now, runId)
  setMeta("last_completed_pass_at", now)
}

export function insertApiLog(row: {
  barcode: string
  method: string
  url: string
  status: number | null
  request_body: string
  response_body: string
  error: string | null
}) {
  getDb()
    .prepare(
      `INSERT INTO api_logs(created_at, barcode, method, url, status, request_body, response_body, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      new Date().toISOString(),
      row.barcode,
      row.method,
      row.url,
      row.status,
      row.request_body,
      row.response_body,
      row.error,
    )
}

export function getDashboardStatus() {
  const displayRunId = getDisplayRunId()
  const run =
    displayRunId === null
      ? undefined
      : (getDb()
          .prepare(`SELECT * FROM sync_runs WHERE id = ?`)
          .get(displayRunId) as Record<string, unknown> | undefined)

  const mappingCount = (
    getDb().prepare(`SELECT COUNT(*) AS c FROM barcode_mapping`).get() as {
      c: number
    }
  ).c

  const latestRunId = displayRunId
  const failures =
    latestRunId === null
      ? 0
      : (
          getDb()
            .prepare(
              `SELECT COUNT(*) AS c FROM sync_queue
               WHERE run_id = ? AND status IN ('skipped', 'failed')`,
            )
            .get(latestRunId) as { c: number }
        ).c

  return {
    mappingCount,
    failureCount: failures,
    latestRun: run ?? null,
    lastPassStartedAt: getMeta("last_pass_started_at"),
    lastCompletedPassAt: getMeta("last_completed_pass_at"),
    lastFileReadAt: getMeta("last_file_read_at"),
    workerStartedAt: getMeta("worker_started_at"),
    mappingRefreshedAt: getMeta("mapping_refreshed_at"),
    lastError: getMeta("last_error"),
    syncIntervalMs: config.syncIntervalMs,
    uploadPaused: getMeta("upload_paused") === "1",
    uploadPausedAt: getMeta("upload_paused_at"),
    csvChangedWhilePaused: getMeta("csv_changed_while_paused") === "1",
    hasToken: config.wbToken.trim().length > 0,
    bulkBatchSize: (() => {
      const raw = getMeta("bulk_batch_size")
      const n = raw ? Number.parseInt(raw, 10) : 100
      return Number.isFinite(n) ? Math.min(1000, Math.max(1, n)) : 100
    })(),
  }
}

export function listFailures(limit = 50, offset = 0) {
  return getDb()
    .prepare(
      `SELECT id, barcode, amount, status, attempts, last_error, updated_at
       FROM sync_queue
       WHERE status IN ('failed', 'skipped')
       AND run_id = (SELECT MAX(id) FROM sync_runs)
       ORDER BY id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(limit, offset)
}

const ITEM_SORT_KEYS: Record<string, string> = {
  id: "q.id",
  barcode: "q.barcode",
  amount: "q.amount",
  status: "q.status",
  amount_before: "q.amount_before",
  updated: "s.updated_at",
}

export function listQueueItems(
  limit = 50,
  offset = 0,
  sort = "id",
  order: "ASC" | "DESC" = "ASC",
) {
  return listRunItemsDetailed(limit, offset, sort, order)
}

export function listRunItemsDetailed(
  limit = 200,
  offset = 0,
  sort = "id",
  order: "ASC" | "DESC" = "ASC",
) {
  const sortCol = ITEM_SORT_KEYS[sort] ?? "q.id"
  const runId = getDisplayRunId()

  if (runId === null) return []

  return getDb()
    .prepare(
      `SELECT
         q.id,
         q.barcode,
         q.amount,
         q.amount_before,
         q.status,
         q.attempts,
         q.last_error,
         q.updated_at AS queue_updated_at,
         q.change_kind,
         s.first_seen_at,
         s.updated_at AS stock_updated_at,
         s.wb_synced_amount,
         s.wb_synced_at
       FROM sync_queue q
       LEFT JOIN stock_state s ON s.barcode = q.barcode
       WHERE q.run_id = ? AND q.status != 'cancelled'
       ORDER BY ${sortCol} ${order}, q.id ASC
       LIMIT ? OFFSET ?`,
    )
    .all(runId, limit, offset)
}

export function listApiLogs(limit = 30, offset = 0) {
  return getDb()
    .prepare(
      `SELECT id, created_at, barcode, method, status, request_body, response_body, error
       FROM api_logs ORDER BY id DESC LIMIT ? OFFSET ?`,
    )
    .all(limit, offset)
}