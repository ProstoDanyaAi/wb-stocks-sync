import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { CsvReadResult } from "../src/csv.js"
import { useIsolatedDb } from "./helpers/test-db.js"

const mapping = [
  { barcode: "a", chrt_id: 1 },
  { barcode: "b", chrt_id: 2 },
]

const iso = useIsolatedDb()

describe("buildWatermarkPass", () => {
  beforeEach(() => iso.setup())
  afterEach(async () => {
    await iso.teardown()
  })

  async function stock() {
    return import("../src/stock-import.js")
  }

  it("zero_all for empty csv", async () => {
    const s = await stock()
    const csv: CsvReadResult = { mode: "empty", rows: [], mtime: null }
    const plan = s.buildWatermarkPass(csv, () => 1, mapping)
    expect(plan.mode).toBe("zero_all")
    expect(plan.queue).toHaveLength(2)
    expect(plan.queue.every((q) => q.amount === 0)).toBe(true)
  })

  it("noop when force touched set is empty", async () => {
    const db = await import("../src/db.js")
    const s = await stock()
    s.applyCsvToStockState({
      mode: "normal",
      rows: [{ barcode: "a", amount: 1, updatedAt: "2026-12-03T12:00:00.000Z" }],
      mtime: "2026-12-03T12:00:00.000Z",
    })
    db.setStockWatermark("1970-01-01T00:00:00.000Z")
    const csv: CsvReadResult = {
      mode: "normal",
      rows: [{ barcode: "a", amount: 1, updatedAt: "2026-12-03T12:00:00.000Z" }],
      mtime: "2026-12-03T12:00:00.000Z",
    }
    const plan = s.buildWatermarkPass(csv, () => 1, mapping, new Set())
    expect(plan.mode).toBe("noop")
  })

  it("filters by touched barcodes only", async () => {
    const db = await import("../src/db.js")
    const s = await stock()
    s.applyCsvToStockState({
      mode: "normal",
      rows: [
        { barcode: "a", amount: 1, updatedAt: "2026-12-03T12:00:00.000Z" },
        { barcode: "b", amount: 2, updatedAt: "2026-12-03T12:00:00.000Z" },
      ],
      mtime: "2026-12-03T12:00:00.000Z",
    })
    db.setStockWatermark("1970-01-01T00:00:00.000Z")
    const csv: CsvReadResult = {
      mode: "normal",
      rows: [
        { barcode: "a", amount: 1, updatedAt: "2026-12-03T12:00:00.000Z" },
        { barcode: "b", amount: 2, updatedAt: "2026-12-03T12:00:00.000Z" },
      ],
      mtime: "2026-12-03T12:00:00.000Z",
    }
    const plan = s.buildWatermarkPass(csv, () => 1, mapping, new Set(["a"]))
    expect(plan.queue).toHaveLength(1)
    expect(plan.queue[0]?.barcode).toBe("a")
  })
})