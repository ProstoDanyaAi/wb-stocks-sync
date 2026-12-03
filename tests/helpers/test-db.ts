import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { vi } from "vitest"

export function tempDbPath() {
  return path.join(os.tmpdir(), `wb-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
}

export function useIsolatedDb() {
  let dbPath = ""
  return {
    setup() {
      dbPath = tempDbPath()
      process.env.SYNC_DB_PATH = dbPath
      process.env.WB_TOKEN = process.env.WB_TOKEN || "test-token-12345678"
      vi.resetModules()
    },
    async teardown() {
      try {
        const { closeDb } = await import("../../src/db.js")
        closeDb()
      } catch {
        /* module may not be loaded */
      }
      vi.resetModules()
      for (const suffix of ["", "-wal", "-shm"]) {
        const p = dbPath + suffix
        if (fs.existsSync(p)) fs.unlinkSync(p)
      }
    },
  }
}