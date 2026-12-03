import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { csvContentHash } from "../src/csv-hash.js"

describe("csvContentHash", () => {
  let dir = ""

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-hash-"))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("returns null for missing file", () => {
    expect(csvContentHash(path.join(dir, "x.csv"))).toBeNull()
  })

  it("is stable for same content", () => {
    const file = path.join(dir, "a.csv")
    fs.writeFileSync(file, "a;b\n", "utf8")
    const h1 = csvContentHash(file)
    const h2 = csvContentHash(file)
    expect(h1).toBeTruthy()
    expect(h1).toBe(h2)
  })

  it("changes when content changes", () => {
    const file = path.join(dir, "a.csv")
    fs.writeFileSync(file, "1;1\n", "utf8")
    const h1 = csvContentHash(file)
    fs.writeFileSync(file, "1;2\n", "utf8")
    const h2 = csvContentHash(file)
    expect(h1).not.toBe(h2)
  })
})