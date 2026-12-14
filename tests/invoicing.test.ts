import { randomUUID } from "node:crypto"

import { eq, sql } from "drizzle-orm"
import { afterAll, beforeEach, describe, expect, it } from "vitest"

import { db, pool } from "@/db"
import {
  invoiceRun,
  invoiceRunDeferredEntry,
  invoiceRunEntry,
  invoiceRunReleasedEntry,
  project,
  user,
  xeroItem,
} from "@/db/schema"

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

const deferred = (runId: string, timeEntryId: string = randomUUID()) => ({
  runId,
  timeEntryId,
  userId: randomUUID(),
  startedAt: from,
})

const entry = (
  runId: string,
  over: Partial<typeof invoiceRunEntry.$inferInsert> = {}
) => ({ runId, timeEntryId: randomUUID(), durationSeconds: 3600, ...over })

beforeEach(async () => {
  await db.execute(
    sql`truncate invoice_run, invoice_run_entry, invoice_run_deferred_entry, invoice_run_released_entry, project, xero_item, "user" restart identity cascade`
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
    ).rejects.toMatchObject(
      violates("invoice_run_xero_invoice_number_upper_key")
    )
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
      db.insert(invoiceRun).values(
        run({
          status: "created",
          xeroInvoiceId: randomUUID(),
          xeroInvoiceNumber: "INV-0",
        })
      )
    ).resolves.toBeDefined()
    await expect(
      db.insert(invoiceRun).values(run({ status: "failed" }))
    ).resolves.toBeDefined()
  })

  it("keeps a Xero invoice id on one run, allowing several nulls", async () => {
    const xeroInvoiceId = randomUUID()
    await db.insert(invoiceRun).values([run(), run()])
    await db.insert(invoiceRun).values(run({ xeroInvoiceId }))
    await expect(
      db.insert(invoiceRun).values(run({ xeroInvoiceId }))
    ).rejects.toMatchObject(violates("invoice_run_xero_invoice_id_key"))
  })

  it("keeps invoice numbers unique ignoring case", async () => {
    await db.insert(invoiceRun).values(run({ xeroInvoiceNumber: "INV-1" }))
    await expect(
      db.insert(invoiceRun).values(run({ xeroInvoiceNumber: "inv-1" }))
    ).rejects.toMatchObject(
      violates("invoice_run_xero_invoice_number_upper_key")
    )
    await expect(
      db.insert(invoiceRun).values(run({ xeroInvoiceNumber: "INV-2" }))
    ).resolves.toBeDefined()
  })

  it("requires an invoice number once a run is created or tagged", async () => {
    for (const status of ["created", "tagged"] as const)
      await expect(
        db
          .insert(invoiceRun)
          .values(run({ status, xeroInvoiceId: randomUUID() }))
      ).rejects.toMatchObject(violates("invoice_run_created_has_number"))
    await expect(
      db.insert(invoiceRun).values(
        run({
          status: "tagged",
          xeroInvoiceId: randomUUID(),
          xeroInvoiceNumber: "INV-3",
        })
      )
    ).resolves.toBeDefined()
    await expect(
      db.insert(invoiceRun).values(run({ status: "failed" }))
    ).resolves.toBeDefined()
  })

  it("stamps when a released entry was released", async () => {
    const r = run()
    await db.insert(invoiceRun).values(r)
    const [row] = await db
      .insert(invoiceRunReleasedEntry)
      .values({ runId: r.id, timeEntryId: randomUUID(), untag: false })
      .returning({ releasedAt: invoiceRunReleasedEntry.releasedAt })
    expect(Math.abs(row.releasedAt.getTime() - Date.now())).toBeLessThan(60_000)
  })

  it("defers a running entry once per run", async () => {
    const a = run()
    const b = run()
    const timeEntryId = randomUUID()
    await db.insert(invoiceRun).values([a, b])
    await db.insert(invoiceRunDeferredEntry).values(deferred(a.id, timeEntryId))

    await expect(
      db.insert(invoiceRunDeferredEntry).values(deferred(a.id, timeEntryId))
    ).rejects.toMatchObject(violates("invoice_run_deferred_entry_pkey"))
    await expect(
      db.insert(invoiceRunDeferredEntry).values(deferred(b.id, timeEntryId))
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

describe("invoice ledger deletes", () => {
  it("refuses to delete a project that has a run", async () => {
    await db.insert(invoiceRun).values(run())
    await expect(
      db.delete(project).where(eq(project.id, projectId))
    ).rejects.toMatchObject(violates("invoice_run_project_id_project_id_fkey"))
  })

  it("keeps a run when the user who created it is deleted", async () => {
    const [u] = await db
      .insert(user)
      .values({ id: randomUUID(), name: "Example", email: "a@example.com" })
      .returning({ id: user.id })
    const r = run({ createdBy: u.id })
    await db.insert(invoiceRun).values(r)

    await db.delete(user).where(eq(user.id, u.id))
    const [kept] = await db
      .select({ createdBy: invoiceRun.createdBy })
      .from(invoiceRun)
      .where(eq(invoiceRun.id, r.id))
    expect(kept).toEqual({ createdBy: null })
  })

  it("deletes a run's entries with the run", async () => {
    const r = run()
    await db.insert(invoiceRun).values(r)
    await db.insert(invoiceRunEntry).values([entry(r.id), entry(r.id)])

    await db.delete(invoiceRun).where(eq(invoiceRun.id, r.id))
    expect(await db.select().from(invoiceRunEntry)).toEqual([])
  })

  it("deletes a run's deferred entries with the run", async () => {
    const r = run()
    await db.insert(invoiceRun).values(r)
    await db
      .insert(invoiceRunDeferredEntry)
      .values([deferred(r.id), deferred(r.id)])

    await db.delete(invoiceRun).where(eq(invoiceRun.id, r.id))
    expect(await db.select().from(invoiceRunDeferredEntry)).toEqual([])
  })
})

describe("xero item cache", () => {
  const item = (code: string) => ({ itemId: randomUUID(), code, raw: {} })

  it("keeps item codes unique", async () => {
    await db.insert(xeroItem).values([item("ITEM-1"), item("ITEM-2")])
    await expect(
      db.insert(xeroItem).values(item("ITEM-1"))
    ).rejects.toMatchObject(violates("xero_item_code_key"))
  })
})
