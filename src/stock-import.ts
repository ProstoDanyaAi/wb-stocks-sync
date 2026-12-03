import type { CsvReadResult } from "./csv.js"
import {
  type ChangeKind,
  getMeta,
  getRowsAfterWatermark,
  getStockAmount,
  getStockWatermark,
  markMissingBarcodesAsDeleted,
  resetStockStateForZeroPass,
  saveCsvBarcodeSnapshot,
  upsertStockFromCsv,
  type StockStateRow,
} from "./db.js"

export type QueueItemPlan = {
  barcode: string
  chrtId: number | null
  amount: number
  changeKind: ChangeKind
}

function kindForAmount(amount: number): ChangeKind {
  return amount === 0 ? "deleted" : "change"
}

export type PassPlan = {
  queue: QueueItemPlan[]
  removedCount: number
  importedCount: number
  maxUpdatedAt: string | null
  mode: "incremental" | "zero_all" | "noop"
}

export function applyCsvToStockState(csv: CsvReadResult): {
  importedCount: number
  removedCount: number
  touchedBarcodes: Set<string>
} {
  const touchedBarcodes = new Set<string>()

  if (csv.mode === "missing" || csv.mode === "empty") {
    const removedCount = resetStockStateForZeroPass()
    return { importedCount: 0, removedCount, touchedBarcodes }
  }

  const fileMtime = csv.mtime ?? new Date().toISOString()
  const present = new Set<string>()

  for (const row of csv.rows) {
    present.add(row.barcode)
    const prev = getStockAmount(row.barcode)
    upsertStockFromCsv(
      row.barcode,
      row.amount,
      row.updatedAt ?? null,
      fileMtime,
    )
    if (prev === null || prev !== row.amount) {
      touchedBarcodes.add(row.barcode)
    }
  }

  const prevRaw = getMeta("last_csv_barcodes")
  const prevList: string[] = prevRaw ? (JSON.parse(prevRaw) as string[]) : []
  for (const barcode of prevList) {
    if (!present.has(barcode)) touchedBarcodes.add(barcode)
  }

  const removedCount = markMissingBarcodesAsDeleted(present)

  saveCsvBarcodeSnapshot(csv.rows.map((r) => r.barcode))
  return {
    importedCount: csv.rows.length,
    removedCount,
    touchedBarcodes,
  }
}

export function buildWatermarkPass(
  csv: CsvReadResult,
  resolveChrtId: (barcode: string) => number | null,
  mapping: Array<{ barcode: string; chrt_id: number }>,
  touchedBarcodes?: Set<string>,
): PassPlan {
  const watermark = getStockWatermark()

  if (csv.mode === "missing" || csv.mode === "empty") {
    return {
      queue: mapping.map((row) => ({
        barcode: row.barcode,
        chrtId: row.chrt_id,
        amount: 0,
        changeKind: "deleted" as const,
      })),
      removedCount: 0,
      importedCount: 0,
      maxUpdatedAt: new Date().toISOString(),
      mode: "zero_all",
    }
  }

  let changed = getRowsAfterWatermark(watermark)
  if (touchedBarcodes && touchedBarcodes.size > 0) {
    changed = changed.filter((row) => touchedBarcodes.has(row.barcode))
  } else if (touchedBarcodes) {
    changed = []
  }

  if (changed.length === 0) {
    return {
      queue: [],
      removedCount: 0,
      importedCount: 0,
      maxUpdatedAt: null,
      mode: "noop",
    }
  }

  const queue = changed.map((row: StockStateRow) => ({
    barcode: row.barcode,
    chrtId: resolveChrtId(row.barcode),
    amount: row.amount,
    changeKind: kindForAmount(row.amount),
  }))

  const maxUpdatedAt = changed.reduce(
    (max, row) => (row.updated_at > max ? row.updated_at : max),
    watermark,
  )

  return {
    queue,
    removedCount: 0,
    importedCount: changed.length,
    maxUpdatedAt,
    mode: "incremental",
  }
}