import { describe, expect, it } from "vitest"

import path from "node:path"

import {
  assertSafeSort,
  isHttpsOrHttpUrl,
  parseLimitOffset,
  resolveStocksPath,
  sanitizeBarcode,
  validateListQuery,
  validateSettingsPatch,
} from "../src/validate.js"

describe("validateSettingsPatch", () => {
  it("accepts valid patch", () => {
    const r = validateSettingsPatch(
      {
        marketplaceApi: "https://marketplace-api.example.ru",
        contentApi: "https://content-api.example.ru",
        warehouseId: 251082,
        stocksCsvPath: "./data/exchange/stocks.csv",
        syncIntervalMs: 60_000,
      },
      false,
    )
    expect(r.ok).toBe(true)
  })

  it("rejects bad url", () => {
    const r = validateSettingsPatch({ marketplaceApi: "not-a-url" }, true)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.marketplaceApi).toBeTruthy()
  })

  it("rejects short token when provided", () => {
    const r = validateSettingsPatch({ wbToken: "short" }, false)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.wbToken).toBeTruthy()
  })

  it("rejects sync interval below 5s", () => {
    const r = validateSettingsPatch({ syncIntervalMs: 1000 }, true)
    expect(r.ok).toBe(false)
  })
})

describe("validateListQuery", () => {
  it("rejects unknown sort", () => {
    const r = validateListQuery({
      limit: 50,
      offset: 0,
      sort: "hack",
      order: "ASC",
    })
    expect(r.ok).toBe(false)
  })

  it("accepts allowed sort", () => {
    const r = validateListQuery({
      limit: 50,
      offset: 0,
      sort: "barcode",
      order: "DESC",
    })
    expect(r.ok).toBe(true)
  })
})

describe("sanitizeBarcode", () => {
  it("allows digits", () => {
    expect(sanitizeBarcode("2031511765629")).toBe("2031511765629")
  })

  it("rejects spaces", () => {
    expect(sanitizeBarcode("bad barcode")).toBeNull()
  })
})

describe("assertSafeSort", () => {
  it("falls back to id", () => {
    expect(assertSafeSort("DROP TABLE")).toBe("id")
  })
})

describe("isHttpsOrHttpUrl", () => {
  it("allows https", () => {
    expect(isHttpsOrHttpUrl("https://api.test/v1")).toBe(true)
  })

  it("rejects ftp", () => {
    expect(isHttpsOrHttpUrl("ftp://x")).toBe(false)
  })
})

describe("parseLimitOffset", () => {
  it("clamps limit to 200", () => {
    const r = parseLimitOffset(new URL("http://x/?limit=999"))
    expect(r?.limit).toBe(200)
  })

  it("returns null for non-numeric", () => {
    expect(parseLimitOffset(new URL("http://x/?limit=abc"))).toBeNull()
  })
})

describe("resolveStocksPath", () => {
  it("resolves relative path against project root", () => {
    const root = "/app"
    expect(resolveStocksPath(root, "./data/stocks.csv")).toBe(
      path.resolve(root, "./data/stocks.csv"),
    )
  })
})