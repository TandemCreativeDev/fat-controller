import { randomUUID } from "node:crypto"

import { sql } from "drizzle-orm"
import { afterAll, beforeEach, describe, expect, it } from "vitest"

import { db, pool } from "@/db"
import { invoiceRun, invoiceRunEntry, project } from "@/db/schema"

const from = new Date("2026-03-01T00:00:00Z")
const to = new Date("2026-03-15T00:00:00Z")

let projectId: string

/** Drizzle wraps the driver error, so the constraint name sits on `cause`. */
const violates = (constraint: string) => ({ cause: { constraint } })

const run = (over: Partial<typeof invoiceRun.$inferInsert> = {}) => ({
  id: randomUUID(),
  projectId,
  windowFrom: from,
  windowTo: to,
  cutoffAt: to,
  source: "manual" as const,
  totalGbp: "100.00",
  ...over,
})

const entry = (
  runId: string,
  over: Partial<typeof invoiceRunEntry.$inferInsert> = {}
) => ({ runId, timeEntryId: randomUUID(), durationSeconds: 3600, ...over })

beforeEach(async () => {
  await db.execute(
    sql`truncate invoice_run, invoice_run_entry, project restart identity cascade`
  )
  const [p] = await db
    .insert(project)
    .values({ name: "Example project" })
    .returning({ id: project.id })
  projectId = p.id
})

afterAll(() => pool.end())

describe("invoice ledger constraints", () => {
  it("refuses to bill a time entry twice, until the first entry is deleted", async () => {
    const a = run()
    const b = run()
    const timeEntryId = randomUUID()
    await db.insert(invoiceRun).values([a, b])
    await db.insert(invoiceRunEntry).values(entry(a.id, { timeEntryId }))

    await expect(
      db.insert(invoiceRunEntry).values(entry(b.id, { timeEntryId }))
    ).rejects.toMatchObject(violates("invoice_run_entry_time_entry_id_key"))

    await db.delete(invoiceRunEntry)
    await expect(
      db.insert(invoiceRunEntry).values(entry(b.id, { timeEntryId }))
    ).resolves.toBeDefined()
  })

  it("keeps invoice numbers unique, allowing several nulls", async () => {
    await db.insert(invoiceRun).values([run(), run()])
    await db.insert(invoiceRun).values(run({ xeroInvoiceNumber: "INV-1" }))
    await expect(
      db.insert(invoiceRun).values(run({ xeroInvoiceNumber: "INV-1" }))
    ).rejects.toMatchObject(violates("invoice_run_xero_invoice_number_key"))
  })

  it("requires the window to start before it ends", async () => {
    await expect(
      db.insert(invoiceRun).values(run({ windowFrom: to, windowTo: from }))
    ).rejects.toMatchObject(violates("invoice_run_window_order"))
    await expect(
      db.insert(invoiceRun).values(run({ windowFrom: from, windowTo: from }))
    ).rejects.toMatchObject(violates("invoice_run_window_order"))
    await expect(db.insert(invoiceRun).values(run())).resolves.toBeDefined()
  })

  it("requires an invoice id once a run is created or tagged", async () => {
    for (const status of ["created", "tagged"] as const)
      await expect(
        db.insert(invoiceRun).values(run({ status }))
      ).rejects.toMatchObject(violates("invoice_run_created_has_invoice"))
    await expect(
      db
        .insert(invoiceRun)
        .values(run({ status: "created", xeroInvoiceId: randomUUID() }))
    ).resolves.toBeDefined()
    await expect(
      db.insert(invoiceRun).values(run({ status: "failed" }))
    ).resolves.toBeDefined()
  })

  it("stores a run's tag name and tag id together, or neither", async () => {
    for (const tag of [{ tagName: "INV-1" }, { tagId: "tag-1" }])
      await expect(
        db.insert(invoiceRun).values(run(tag))
      ).rejects.toMatchObject(violates("invoice_run_tag_pair"))
    await expect(
      db.insert(invoiceRun).values(run({ tagName: "INV-1", tagId: "tag-1" }))
    ).resolves.toBeDefined()
  })

  it("requires a positive duration", async () => {
    const r = run()
    await db.insert(invoiceRun).values(r)
    for (const durationSeconds of [0, -60])
      await expect(
        db.insert(invoiceRunEntry).values(entry(r.id, { durationSeconds }))
      ).rejects.toMatchObject(violates("invoice_run_entry_duration_positive"))
    await expect(
      db.insert(invoiceRunEntry).values(entry(r.id))
    ).resolves.toBeDefined()
  })
})
