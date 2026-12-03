import fs from "node:fs"

import { sanitizeBarcode } from "./validate.js"

export type FileMode = "normal" | "empty" | "missing"

export type StockRow = {
  barcode: string
  amount: number
  /** ISO-8601 из колонки CSV, если есть */
  updatedAt?: string
}

export type CsvReadResult = {
  mode: FileMode
  rows: StockRow[]
  mtime: string | null
}

function parseAmount(raw: string): number | null {
  const n = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(n) || n < 0) return null
  return n
}

function parseUpdatedAt(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined
  const value = raw.trim()
  const asDate = Date.parse(value)
  if (Number.isFinite(asDate)) return new Date(asDate).toISOString()
  return undefined
}

function isHeaderRow(barcode: string, parts: string[]): boolean {
  const b = barcode.toLowerCase()
  return (
    b === "баркод" ||
    b === "barcode" ||
    parts.some((p) => {
      const x = p.trim().toLowerCase()
      return x === "остаток" || x === "updated_at" || x === "обновлен"
    })
  )
}

export function readStocksCsv(filePath: string): CsvReadResult {
  if (!fs.existsSync(filePath)) {
    return { mode: "missing", rows: [], mtime: null }
  }

  const stat = fs.statSync(filePath)
  const content = fs.readFileSync(filePath, "utf8").trim()
  if (!content) {
    return { mode: "empty", rows: [], mtime: stat.mtime.toISOString() }
  }

  const rows: StockRow[] = []
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split(";")
    const barcodeRaw = parts[0]?.trim()
    const amountRaw = parts[1]
    if (!barcodeRaw || amountRaw === undefined) continue
    if (isHeaderRow(barcodeRaw, parts)) continue
    const barcode = sanitizeBarcode(barcodeRaw)
    const amount = parseAmount(amountRaw)
    if (!barcode || amount === null) continue
    const updatedAt = parseUpdatedAt(parts[2])
    rows.push({ barcode, amount, ...(updatedAt ? { updatedAt } : {}) })
  }

  if (rows.length === 0) {
    return { mode: "empty", rows: [], mtime: stat.mtime.toISOString() }
  }

  return { mode: "normal", rows, mtime: stat.mtime.toISOString() }
}