import { randomUUID } from "node:crypto"

import { eq } from "drizzle-orm"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

import { db, pool } from "@/db"
import {
  invoiceRun,
  invoiceRunDeferredEntry,
  invoiceRunEntry,
  project,
} from "@/db/schema"
import { addDays, londonDate } from "@/lib/forecast"
import { getInvoicing, reasonText } from "@/lib/invoicing-store"
import { ALICE, addProject, seedBase } from "./invoice-stub"

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
})

describe("reasonText", () => {
  it("counts a single day as one", () => {
    expect(
      reasonText({
        reason: "days differ",
        figure: {
          invoiced: "1.0000",
          tracked: "1.0000",
          exact: "1.0000",
          difference: "0",
          rounding: "0.0000",
        },
      })
    ).toBe("Invoiced 1 day but 1 was tracked.")
    expect(
      reasonText({
        reason: "days differ",
        figure: {
          invoiced: "3.0000",
          tracked: "1.7500",
          exact: "1.8000",
          difference: "1.25",
          rounding: null,
        },
      })
    ).toBe("Invoiced 3 days but 1.75 were tracked.")
  })
})

describe("getInvoicing runs", () => {
  let projectId: string
  let entryId: string
  let runId: string

  beforeEach(async () => {
    vi.stubGlobal("fetch", vi.fn())
    const now = new Date()
    await seedBase(now)
    const today = londonDate(now)
    ;({ projectId, entryId } = await addProject({
      code: "99-701",
      name: "Untagged example",
      anchor: today,
      entryStart: new Date(`${addDays(today, -1)}T09:00:00Z`),
    }))
    runId = randomUUID()
    await db.insert(invoiceRun).values({
      id: runId,
      projectId,
      windowFrom: new Date(0),
      windowTo: now,
      cutoffAt: now,
      status: "created",
      source: "manual",
      xeroInvoiceId: randomUUID(),
      xeroInvoiceNumber: "99-701-I01",
      totalGbp: "400.00",
    })
    await db
      .insert(invoiceRunEntry)
      .values({ runId, timeEntryId: entryId, durationSeconds: 8 * 3600 })
  })

  it("offers Retry tags on a created run with untagged entries", async () => {
    const { runs } = await getInvoicing()
    expect(runs[0].untaggedEntries).toBe(1)
  })

  it("offers no Retry tags when the project does not tag its entries", async () => {
    await db
      .update(project)
      .set({ invoiceTagTemplate: "" })
      .where(eq(project.id, projectId))

    const { runs } = await getInvoicing()
    expect(runs[0].untaggedEntries).toBe(0)
  })

  it("names the timers that were running when the run was made", async () => {
    await db.insert(invoiceRunDeferredEntry).values({
      runId,
      timeEntryId: randomUUID(),
      userId: ALICE,
      startedAt: new Date("2026-03-03T09:00:00Z"),
    })

    const { runs } = await getInvoicing()
    expect(runs[0].runningTimers).toEqual([
      { name: "Alice Example", since: "2026-03-03T09:00:00.000Z" },
    ])
  })
})
