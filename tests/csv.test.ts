import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { readStocksCsv } from "../src/csv.js"

describe("readStocksCsv", () => {
  let dir = ""

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-csv-"))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("parses barcode and amount", () => {
    const file = path.join(dir, "stocks.csv")
    fs.writeFileSync(file, "2031511765629;136\n2031511765630;0\n", "utf8")
    const r = readStocksCsv(file)
    expect(r.mode).toBe("normal")
    expect(r.rows).toHaveLength(2)
    expect(r.rows[0]).toMatchObject({ barcode: "2031511765629", amount: 136 })
  })

  it("skips header row", () => {
    const file = path.join(dir, "stocks.csv")
    fs.writeFileSync(file, "barcode;остаток\n2031511765629;5\n", "utf8")
    const r = readStocksCsv(file)
    expect(r.rows).toHaveLength(1)
  })

  it("skips invalid barcode and negative amount", () => {
    const file = path.join(dir, "stocks.csv")
    fs.writeFileSync(
      file,
      "bad barcode;5\n2031511765629;-1\n2031511765630;3\n",
      "utf8",
    )
    const r = readStocksCsv(file)
    expect(r.rows).toEqual([{ barcode: "2031511765630", amount: 3 }])
  })

  it("returns missing when file absent", () => {
    expect(readStocksCsv(path.join(dir, "nope.csv")).mode).toBe("missing")
  })

  it("returns empty when file has no data rows", () => {
    const file = path.join(dir, "stocks.csv")
    fs.writeFileSync(file, "barcode;остаток\n", "utf8")
    expect(readStocksCsv(file).mode).toBe("empty")
  })

  it("parses optional updated_at", () => {
    const file = path.join(dir, "stocks.csv")
    fs.writeFileSync(
      file,
      "2031511765629;5;2026-12-03T10:00:00.000Z\n",
      "utf8",
    )
    const r = readStocksCsv(file)
    expect(r.rows[0]?.updatedAt).toBe("2026-12-03T10:00:00.000Z")
  })
})