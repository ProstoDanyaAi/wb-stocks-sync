import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { CsvReadResult } from "../src/csv.js"
import { useIsolatedDb } from "./helpers/test-db.js"

const mapping = [{ barcode: "sku-1", chrt_id: 10 }]

const iso = useIsolatedDb()

async function loadDb() {
  return import("../src/db.js")
}

async function loadStockImport() {
  return import("../src/stock-import.js")
}

describe("watermark incremental", () => {
  beforeEach(() => iso.setup())
  afterEach(async () => {
    await iso.teardown()
  })

  it("queues only rows after watermark", async () => {
    const db = await loadDb()
    const stock = await loadStockImport()

    const csv: CsvReadResult = {
      mode: "normal",
      rows: [{ barcode: "sku-1", amount: 5, updatedAt: "2026-12-03T10:00:00.000Z" }],
      mtime: "2026-12-03T09:00:00.000Z",
    }
    stock.applyCsvToStockState(csv)
    db.setStockWatermark("2026-12-03T09:30:00.000Z")

    const plan = stock.buildWatermarkPass(csv, () => 10, mapping)
    expect(plan.mode).toBe("incremental")
    expect(plan.queue).toHaveLength(1)
  })

  it("skips when watermark covers all rows", async () => {
    const db = await loadDb()
    const stock = await loadStockImport()

    const csv: CsvReadResult = {
      mode: "normal",
      rows: [{ barcode: "sku-1", amount: 5, updatedAt: "2026-12-03T10:00:00.000Z" }],
      mtime: "2026-12-03T09:00:00.000Z",
    }
    stock.applyCsvToStockState(csv)
    db.setStockWatermark("2026-12-03T11:00:00.000Z")

    const plan = stock.buildWatermarkPass(csv, () => 10, mapping)
    expect(plan.mode).toBe("noop")
  })

  it("detects amount change via file mtime when no updated_at column", async () => {
    const db = await loadDb()
    const stock = await loadStockImport()

    stock.applyCsvToStockState({
      mode: "normal",
      rows: [{ barcode: "sku-1", amount: 1 }],
      mtime: "2026-12-01T10:00:00.000Z",
    })
    db.setStockWatermark("2026-12-02T00:00:00.000Z")

    stock.applyCsvToStockState({
      mode: "normal",
      rows: [{ barcode: "sku-1", amount: 9 }],
      mtime: "2026-12-03T10:00:00.000Z",
    })

    const pending = db.getRowsAfterWatermark(db.getStockWatermark())
    expect(pending).toHaveLength(1)
    expect(pending[0]?.amount).toBe(9)
  })
})