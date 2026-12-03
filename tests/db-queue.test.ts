import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { useIsolatedDb } from "./helpers/test-db.js"

const iso = useIsolatedDb()

describe("queue and display run", () => {
  beforeEach(() => iso.setup())
  afterEach(async () => {
    await iso.teardown()
  })

  async function db() {
    return import("../src/db.js")
  }

  it("cancelPendingQueue zeroes pending_count on run", async () => {
    const d = await db()
    const runId = d.createRun("normal", "test")
    d.enqueueItems(runId, [
      { barcode: "x", chrtId: 1, amount: 5, changeKind: "change" },
      { barcode: "y", chrtId: 2, amount: 0, changeKind: "deleted" },
    ])
    let run = d
      .getDb()
      .prepare(`SELECT pending_count FROM sync_runs WHERE id = ?`)
      .get(runId) as { pending_count: number }
    expect(run.pending_count).toBe(2)

    d.cancelPendingQueue()
    run = d
      .getDb()
      .prepare(`SELECT pending_count FROM sync_runs WHERE id = ?`)
      .get(runId) as { pending_count: number }
    expect(run.pending_count).toBe(0)
  })

  it("hideChangesInUi hides completed run from display", async () => {
    const d = await db()
    const runId = d.createRun("normal", "test")
    d.enqueueItems(runId, [
      { barcode: "x", chrtId: 1, amount: 5, changeKind: "change" },
    ])
    d.markQueueItem(
      (
        d.getDb().prepare(`SELECT id FROM sync_queue LIMIT 1`).get() as {
          id: number
        }
      ).id,
      { status: "success", attempts: 1, barcode: "x", amount: 5 },
    )
    expect(d.getDisplayRunId()).toBe(runId)

    d.hideChangesInUi()
    expect(d.getDisplayRunId()).toBeNull()
  })

  it("hideChangesInUi still shows run with pending items", async () => {
    const d = await db()
    const runId = d.createRun("normal", "test")
    d.enqueueItems(runId, [
      { barcode: "x", chrtId: 1, amount: 5, changeKind: "change" },
    ])
    d.hideChangesInUi()
    expect(d.getDisplayRunId()).toBe(runId)
  })

  it("showChangesInUi restores display after hide", async () => {
    const d = await db()
    const runId = d.createRun("normal", "test")
    d.enqueueItems(runId, [
      { barcode: "x", chrtId: 1, amount: 5, changeKind: "change" },
    ])
    d.markQueueItem(
      (
        d.getDb().prepare(`SELECT id FROM sync_queue LIMIT 1`).get() as {
          id: number
        }
      ).id,
      { status: "success", attempts: 1, barcode: "x", amount: 5 },
    )
    d.hideChangesInUi()
    expect(d.isChangesViewCleared()).toBe(true)
    d.showChangesInUi()
    expect(d.getDisplayRunId()).toBe(runId)
  })

  it("pickNextPendingBatch respects limit", async () => {
    const d = await db()
    const runId = d.createRun("normal", "test")
    d.enqueueItems(runId, [
      { barcode: "a", chrtId: 1, amount: 1, changeKind: "change" },
      { barcode: "b", chrtId: 2, amount: 2, changeKind: "change" },
      { barcode: "c", chrtId: 3, amount: 3, changeKind: "change" },
    ])
    expect(d.pickNextPendingBatch(2)).toHaveLength(2)
  })
})