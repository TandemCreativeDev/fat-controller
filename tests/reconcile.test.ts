import { randomUUID } from "node:crypto"

import { eq, sql } from "drizzle-orm"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

import { db, pool } from "@/db"
import {
  invoiceRun,
  invoiceRunEntry,
  project,
  projectSolidtime,
  reconcileDecision,
  solidtimeTag,
  solidtimeTimeEntry,
  user,
  xeroInvoice,
  xeroInvoiceLine,
} from "@/db/schema"

vi.hoisted(() => {
  process.env.SOLIDTIME_API_URL = "https://solidtime.example.com"
  process.env.SOLIDTIME_API_TOKEN = "test-token"
  process.env.SOLIDTIME_ORGANIZATION_ID = "org-1"
})

const {
  applyReconcile,
  applyReconcileLocked,
  clearReconcileDecision,
  rebuildReconciled,
  reconcileReport,
  saveReconcileDecision,
} = await import("@/lib/reconcile-store")

const id = (kind: number, n: number) =>
  `ffffffff-${String(kind).padStart(4, "0")}-4000-8000-${String(n).padStart(12, "0")}`
const ST_PROJECT = id(4, 1)
const ST_SECOND = id(4, 2)
const ALICE = id(5, 1)
const DAY_SECONDS = 7.5 * 3600

/** Drizzle wraps the driver error, so the constraint name sits on `cause`. */
const violates = (constraint: string) => ({ cause: { constraint } })

const stubFetch = vi.fn(async () => new Response("unexpected", { status: 500 }))

let projectId: string
let directorId: string
const entryIds = new Map<number, string>()

/** One whole day at 09:00 UTC on the given March 2026 date. */
async function addDay(
  date: number,
  over: Partial<typeof solidtimeTimeEntry.$inferInsert> = {}
) {
  const entryId = id(1, date * 10 + entryIds.size)
  entryIds.set(date, entryId)
  const start = new Date(Date.UTC(2026, 2, date, 9))
  await db.insert(solidtimeTimeEntry).values({
    id: entryId,
    userId: ALICE,
    projectId: ST_PROJECT,
    start,
    end: new Date(start.getTime() + DAY_SECONDS * 1000),
    durationSeconds: DAY_SECONDS,
    billable: true,
    type: "work",
    raw: {},
    ...over,
  })
  return entryId
}
const entry = (date: number) => entryIds.get(date)!

let invoiceCount = 0
async function addInvoice(o: {
  number: string
  sentOn: number
  days: string
  status?: string
  subTotal?: string
}) {
  const invoiceId = id(2, ++invoiceCount)
  await db.insert(xeroInvoice).values({
    invoiceId,
    type: "ACCREC",
    invoiceNumber: o.number,
    date: `2026-03-${String(o.sentOn).padStart(2, "0")}`,
    status: o.status ?? "AUTHORISED",
    subTotal: o.subTotal ?? "1200.00",
    sentAt: new Date(Date.UTC(2026, 2, o.sentOn, 17)),
    raw: {},
  })
  await db.insert(xeroInvoiceLine).values({
    lineItemId: randomUUID(),
    invoiceId,
    description: "Development",
    itemCode: "DAY",
    quantity: o.days,
  })
  return invoiceId
}

const reconciledRuns = () =>
  db.select().from(invoiceRun).where(eq(invoiceRun.source, "reconciled"))
const entriesOf = async (runId: string) =>
  (
    await db
      .select({ id: invoiceRunEntry.timeEntryId })
      .from(invoiceRunEntry)
      .where(eq(invoiceRunEntry.runId, runId))
  )
    .map((r) => r.id)
    .sort()
const ids = (...dates: number[]) => dates.map(entry).sort()
const counts = async () => ({
  runs: (await db.select().from(invoiceRun)).length,
  entries: (await db.select().from(invoiceRunEntry)).length,
})

beforeEach(async () => {
  await db.execute(
    sql`truncate reconcile_decision, invoice_run, invoice_run_entry, project, project_solidtime, solidtime_time_entry, solidtime_tag, xero_invoice, xero_invoice_line, xero_item, sync_lock, settings, "user" restart identity cascade`
  )
  entryIds.clear()
  invoiceCount = 0
  stubFetch.mockClear()
  vi.stubGlobal("fetch", stubFetch)
  const [p] = await db
    .insert(project)
    .values({ code: "99-901", name: "Example Build", xeroItemCode: "DAY" })
    .returning({ id: project.id })
  projectId = p.id
  await db
    .insert(projectSolidtime)
    .values({ solidtimeProjectId: ST_PROJECT, projectId })
  const [u] = await db
    .insert(user)
    .values({
      id: "director-1",
      name: "Director",
      email: "director@example.com",
      emailVerified: true,
    })
    .returning({ id: user.id })
  directorId = u.id
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
})

/** Nine days from 2 to 10 March, split across three invoices of three days. */
async function seedThree() {
  for (let d = 2; d <= 10; d++) await addDay(d)
  const first = await addInvoice({ number: "99-901-I01", sentOn: 4, days: "3" })
  const second = await addInvoice({
    number: "99-901-I02",
    sentOn: 7,
    days: "3",
  })
  const third = await addInvoice({
    number: "99-901-I03",
    sentOn: 10,
    days: "3",
  })
  return { first, second, third }
}

describe("applyReconcile", () => {
  it("records each matched invoice once as a reconciled run, and a second apply writes nothing", async () => {
    const { first, second, third } = await seedThree()

    expect(await applyReconcile()).toMatchObject({
      status: "done",
      recorded: 3,
      removed: 0,
    })

    const runs = await reconciledRuns()
    expect(runs).toHaveLength(3)
    const byInvoice = new Map(runs.map((r) => [r.xeroInvoiceId, r]))
    expect(await entriesOf(byInvoice.get(first)!.id)).toEqual(ids(2, 3, 4))
    expect(await entriesOf(byInvoice.get(second)!.id)).toEqual(ids(5, 6, 7))
    expect(await entriesOf(byInvoice.get(third)!.id)).toEqual(ids(8, 9, 10))
    expect(byInvoice.get(first)).toMatchObject({
      status: "created",
      xeroInvoiceNumber: "99-901-I01",
      totalGbp: "1200.00",
      projectId,
    })
    expect(byInvoice.get(first)!.cutoffAt).toEqual(
      new Date("2026-03-04T17:00:00Z")
    )
    const before = await counts()
    const ids1 = runs.map((r) => r.id).sort()

    expect(await applyReconcile()).toMatchObject({ recorded: 0, removed: 0 })

    expect(await counts()).toEqual(before)
    expect((await reconciledRuns()).map((r) => r.id).sort()).toEqual(ids1)
    expect(stubFetch).not.toHaveBeenCalled()
  })

  it("rebuilds the runs once invoice-number tags move entries between invoices", async () => {
    const { first, second, third } = await seedThree()
    await applyReconcile()
    await db.insert(solidtimeTag).values([
      { id: id(6, 1), name: "99-901-I01" },
      { id: id(6, 2), name: "99-901-I02" },
    ])
    const tag = (date: number, tagId: string) =>
      db
        .update(solidtimeTimeEntry)
        .set({ raw: { tags: [tagId] } })
        .where(eq(solidtimeTimeEntry.id, entry(date)))
    for (const d of [2, 3, 5]) await tag(d, id(6, 1))
    for (const d of [4, 6, 7]) await tag(d, id(6, 2))

    expect(await applyReconcile()).toMatchObject({ recorded: 3, removed: 3 })

    const byInvoice = new Map(
      (await reconciledRuns()).map((r) => [r.xeroInvoiceId, r])
    )
    expect(await entriesOf(byInvoice.get(first)!.id)).toEqual(ids(2, 3, 5))
    expect(await entriesOf(byInvoice.get(second)!.id)).toEqual(ids(4, 6, 7))
    expect(await entriesOf(byInvoice.get(third)!.id)).toEqual(ids(8, 9, 10))
    expect(await applyReconcile()).toMatchObject({ recorded: 0, removed: 0 })
  })

  it.each([
    ["window", { kind: "window", from: "2026-03-02", to: "2026-03-03" }],
    ["skip", { kind: "skip" }],
  ] as const)(
    "settles an invoice a %s decided whose entries are tagged with its number",
    async (_, decision) => {
      const { first } = await seedThree()
      await db.insert(solidtimeTag).values({ id: id(6, 1), name: "99-901-I01" })
      await db
        .update(solidtimeTimeEntry)
        .set({ raw: { tags: [id(6, 1)] } })
        .where(eq(solidtimeTimeEntry.id, entry(9)))

      await saveReconcileDecision(first, decision, directorId)

      expect(await applyReconcile()).toMatchObject({ recorded: 0, removed: 0 })
      const runs = await reconciledRuns()
      const own = runs.find((r) => r.xeroInvoiceId === first)!
      const others = runs.filter((r) => r.xeroInvoiceId !== first)
      expect(await entriesOf(own.id)).toEqual(
        decision.kind === "window" ? ids(2, 3, 9) : []
      )
      for (const r of others)
        expect(await entriesOf(r.id)).not.toContain(entry(9))
    }
  )

  it("counts an entry that is not billable, and every Solidtime project under the code", async () => {
    await addDay(2, { billable: false })
    await addDay(3)
    await db
      .insert(projectSolidtime)
      .values({ solidtimeProjectId: ST_SECOND, projectId })
    await addDay(4, { projectId: ST_SECOND })
    await addDay(5, { projectId: id(4, 3) })
    const invoice = await addInvoice({
      number: "99-901-I01",
      sentOn: 6,
      days: "3",
    })

    await applyReconcile()

    const [run] = await reconciledRuns()
    expect(run.xeroInvoiceId).toBe(invoice)
    expect(await entriesOf(run.id)).toEqual(ids(2, 3, 4))
  })

  it("writes no run for a flagged invoice, and a window decision turns it into one", async () => {
    for (let d = 2; d <= 10; d++) await addDay(d)
    const first = await addInvoice({
      number: "99-901-I01",
      sentOn: 4,
      days: "5",
    })
    const second = await addInvoice({
      number: "99-901-I02",
      sentOn: 10,
      days: "6",
    })

    await applyReconcile()

    let runs = await reconciledRuns()
    expect(runs.map((r) => r.xeroInvoiceId)).toEqual([second])
    const [flagged] = (await reconcileReport(projectId))[0].rows
    expect(flagged).toMatchObject({
      invoiceId: first,
      outcome: "flagged",
      reason: "days differ",
      recorded: false,
      figure: { invoiced: "5.0000", tracked: "3.0000" },
    })
    const stale = runs[0].id
    const window = {
      kind: "window",
      from: "2026-03-02",
      to: "2026-03-04",
    } as const

    expect(await saveReconcileDecision(first, window, directorId)).toEqual({
      status: "mismatch",
      invoiced: "5.0000",
      tracked: "3.0000",
    })
    expect(await db.select().from(reconcileDecision)).toEqual([])

    const result = await saveReconcileDecision(first, window, directorId, {
      force: true,
    })

    expect(result).toMatchObject({ status: "done", recorded: 2, removed: 1 })
    runs = await reconciledRuns()
    const byInvoice = new Map(runs.map((r) => [r.xeroInvoiceId, r]))
    expect(await entriesOf(byInvoice.get(first)!.id)).toEqual(ids(2, 3, 4))
    expect(await entriesOf(byInvoice.get(second)!.id)).toEqual(
      ids(5, 6, 7, 8, 9, 10)
    )
    expect(byInvoice.get(second)!.id).not.toBe(stale)
    expect(await applyReconcile()).toMatchObject({ recorded: 0, removed: 0 })
  })

  it("undoes a decision, matching the invoice automatically again", async () => {
    const { first } = await seedThree()
    await saveReconcileDecision(first, { kind: "skip" }, directorId)
    expect(
      (await reconcileReport(projectId))[0].rows.find(
        (r) => r.invoiceId === first
      )
    ).toMatchObject({ outcome: "resolved" })

    expect(await clearReconcileDecision(first)).toMatchObject({
      status: "done",
    })

    expect(await db.select().from(reconcileDecision)).toEqual([])
    const runs = await reconciledRuns()
    expect(runs).toHaveLength(3)
    expect(
      await entriesOf(runs.find((r) => r.xeroInvoiceId === first)!.id)
    ).toEqual(ids(2, 3, 4))
  })

  it("rebuilds later invoices from the new boundary when a decision moves it", async () => {
    for (let d = 2; d <= 10; d++) await addDay(d)
    const first = await addInvoice({
      number: "99-901-I01",
      sentOn: 4,
      days: "5",
    })
    const second = await addInvoice({
      number: "99-901-I02",
      sentOn: 10,
      days: "4",
    })
    await applyReconcile()
    expect(await reconciledRuns()).toEqual([])

    await saveReconcileDecision(
      first,
      { kind: "window", from: "2026-03-02", to: "2026-03-06" },
      directorId
    )

    const byInvoice = new Map(
      (await reconciledRuns()).map((r) => [r.xeroInvoiceId, r])
    )
    expect(await entriesOf(byInvoice.get(first)!.id)).toEqual(
      ids(2, 3, 4, 5, 6)
    )
    expect(await entriesOf(byInvoice.get(second)!.id)).toEqual(ids(7, 8, 9, 10))
  })

  it("deletes a run a later decision made out of date, and rebuilds the rest", async () => {
    const { first, second, third } = await seedThree()
    await applyReconcile()
    expect(await reconciledRuns()).toHaveLength(3)

    const result = await saveReconcileDecision(
      first,
      { kind: "skip" },
      directorId
    )

    expect(result).toMatchObject({ status: "done", recorded: 2, removed: 3 })
    const runs = await reconciledRuns()
    const byInvoice = new Map(runs.map((r) => [r.xeroInvoiceId, r]))
    expect([...byInvoice.keys()].sort()).toEqual([first, third].sort())
    expect(await entriesOf(byInvoice.get(first)!.id)).toEqual([])
    expect(await entriesOf(byInvoice.get(third)!.id)).toEqual(ids(8, 9, 10))
    const rows = (await reconcileReport(projectId))[0].rows
    expect(rows.map((r) => [r.invoiceId, r.outcome])).toEqual([
      [first, "resolved"],
      [second, "flagged"],
      [third, "matched"],
    ])
  })

  it("leaves a run the app created alone, and never gives its entries to another invoice", async () => {
    const { first, second } = await seedThree()
    const manual = randomUUID()
    await db.insert(invoiceRun).values({
      id: manual,
      projectId,
      windowFrom: new Date("2026-03-01T00:00:00Z"),
      windowTo: new Date("2026-03-04T17:00:00Z"),
      cutoffAt: new Date("2026-03-04T17:00:00Z"),
      status: "created",
      source: "manual",
      xeroInvoiceId: first,
      xeroInvoiceNumber: "99-901-I01",
      totalGbp: "1200.00",
    })
    await db.insert(invoiceRunEntry).values(
      ids(2, 3, 4).map((timeEntryId) => ({
        runId: manual,
        timeEntryId,
        durationSeconds: DAY_SECONDS,
      }))
    )

    await applyReconcile()

    const [kept] = await db
      .select()
      .from(invoiceRun)
      .where(eq(invoiceRun.id, manual))
    expect(kept.source).toBe("manual")
    expect(await entriesOf(manual)).toEqual(ids(2, 3, 4))
    const runs = await reconciledRuns()
    expect(runs.map((r) => r.xeroInvoiceId)).not.toContain(first)
    expect(runs).toHaveLength(2)
    const other = runs.find((r) => r.xeroInvoiceId === second)!
    expect(await entriesOf(other.id)).toEqual(ids(5, 6, 7))
    expect(
      (await reconcileReport(projectId))[0].rows.map((r) => [
        r.invoiceId,
        r.outcome,
        r.recorded,
      ])
    ).toContainEqual([first, "recorded", true])
  })

  it("never deletes a scheduled or manual run, whatever a decision says", async () => {
    const { first } = await seedThree()
    await applyReconcile()
    const scheduled = randomUUID()
    await db.insert(invoiceRun).values({
      id: scheduled,
      projectId,
      windowFrom: new Date("2026-03-10T17:00:00Z"),
      windowTo: new Date("2026-03-12T17:00:00Z"),
      cutoffAt: new Date("2026-03-12T17:00:00Z"),
      status: "created",
      source: "scheduled",
      xeroInvoiceId: randomUUID(),
      xeroInvoiceNumber: "99-901-I04",
      totalGbp: "10.00",
    })

    await saveReconcileDecision(first, { kind: "skip" }, directorId)

    expect(
      (await db.select().from(invoiceRun).where(eq(invoiceRun.id, scheduled)))
        .length
    ).toBe(1)
  })

  it.each(["created", "released"] as const)(
    "flags an invoice reusing the number of a %s run for another invoice, and records nothing for it",
    async (status) => {
      for (let d = 2; d <= 4; d++) await addDay(d)
      const reused = await addInvoice({
        number: "99-901-I01",
        sentOn: 4,
        days: "3",
      })
      await db.insert(invoiceRun).values({
        projectId,
        windowFrom: new Date("2026-02-01T00:00:00Z"),
        windowTo: new Date("2026-03-01T12:00:00Z"),
        cutoffAt: new Date("2026-03-01T12:00:00Z"),
        status,
        source: "manual",
        xeroInvoiceId: randomUUID(),
        xeroInvoiceNumber: "99-901-I01",
        totalGbp: "10.00",
      })

      expect(await applyReconcile()).toMatchObject({ recorded: 0 })

      expect(await reconciledRuns()).toHaveLength(0)
      const row = (await reconcileReport(projectId))[0].rows.find(
        (r) => r.invoiceId === reused
      )
      expect(row).toMatchObject({
        outcome: "flagged",
        reason: "number already in the ledger for another invoice",
        entryIds: [],
        recorded: false,
      })
    }
  )

  it("flags invoices sharing a number in any case, and still reconciles other projects", async () => {
    for (let d = 2; d <= 7; d++) await addDay(d)
    const first = await addInvoice({
      number: "99-901-I01",
      sentOn: 4,
      days: "3",
    })
    const second = await addInvoice({
      number: "99-901-i01",
      sentOn: 7,
      days: "3",
    })
    const [other] = await db
      .insert(project)
      .values({ code: "99-902", name: "Other Build", xeroItemCode: "DAY" })
      .returning({ id: project.id })
    await db
      .insert(projectSolidtime)
      .values({ solidtimeProjectId: ST_SECOND, projectId: other.id })
    await addDay(9, { projectId: ST_SECOND })
    const elsewhere = await addInvoice({
      number: "99-902-I01",
      sentOn: 9,
      days: "1",
    })

    expect(await applyReconcile()).toMatchObject({
      status: "done",
      recorded: 1,
    })

    const runs = await reconciledRuns()
    expect(runs.map((r) => r.xeroInvoiceId)).toEqual([elsewhere])
    const rows = (await reconcileReport(projectId))[0].rows
    for (const invoiceId of [first, second])
      expect(rows.find((r) => r.invoiceId === invoiceId)).toMatchObject({
        outcome: "flagged",
        reason: "another invoice in Xero has the same number",
        entryIds: [],
      })
  })

  it("records nothing for an invoice whose number a pending run holds", async () => {
    for (let d = 2; d <= 4; d++) await addDay(d)
    await addInvoice({ number: "99-901-I01", sentOn: 4, days: "3" })
    await db.insert(invoiceRun).values({
      projectId,
      windowFrom: new Date("2026-03-04T17:00:00Z"),
      windowTo: new Date("2026-03-05T12:00:00Z"),
      cutoffAt: new Date("2026-03-05T12:00:00Z"),
      status: "pending",
      source: "manual",
      xeroInvoiceNumber: "99-901-I01",
      totalGbp: "10.00",
    })

    expect(await applyReconcileLocked()).toMatchObject({ recorded: 0 })

    expect(await reconciledRuns()).toHaveLength(0)
  })

  it("rebuilds every reconciled run on request, forgetting decisions and keeping the app's own runs", async () => {
    const { first } = await seedThree()
    await saveReconcileDecision(first, { kind: "skip" }, directorId)
    const before = (await reconciledRuns()).map((r) => r.id).sort()
    const scheduled = randomUUID()
    await db.insert(invoiceRun).values({
      id: scheduled,
      projectId,
      windowFrom: new Date("2026-03-10T17:00:00Z"),
      windowTo: new Date("2026-03-12T17:00:00Z"),
      cutoffAt: new Date("2026-03-12T17:00:00Z"),
      status: "created",
      source: "scheduled",
      xeroInvoiceId: randomUUID(),
      xeroInvoiceNumber: "99-901-I04",
      totalGbp: "10.00",
    })

    expect(await rebuildReconciled()).toMatchObject({
      status: "done",
      recorded: 3,
      removed: before.length,
    })

    const after = await reconciledRuns()
    expect(after.map((r) => r.id).sort()).not.toEqual(before)
    expect(
      await entriesOf(after.find((r) => r.xeroInvoiceId === first)!.id)
    ).toEqual(ids(2, 3, 4))
    expect(
      await db.select().from(invoiceRun).where(eq(invoiceRun.id, scheduled))
    ).toHaveLength(1)
    expect(await db.select().from(reconcileDecision)).toEqual([])
  })

  it("rebuilds without settling a pending run, leaving it and its entries alone", async () => {
    await seedThree()
    await applyReconcile()
    const pending = randomUUID()
    await db.insert(invoiceRun).values({
      id: pending,
      projectId,
      windowFrom: new Date("2026-03-10T17:00:00Z"),
      windowTo: new Date("2026-03-12T17:00:00Z"),
      cutoffAt: new Date("2026-03-12T17:00:00Z"),
      status: "pending",
      source: "manual",
      xeroInvoiceNumber: "99-901-I04",
      totalGbp: "10.00",
    })
    const late = await addDay(11)
    await db
      .insert(invoiceRunEntry)
      .values({
        runId: pending,
        timeEntryId: late,
        durationSeconds: DAY_SECONDS,
      })

    expect(await rebuildReconciled()).toMatchObject({
      status: "done",
      recorded: 3,
      removed: 3,
    })

    expect(stubFetch).not.toHaveBeenCalled()
    const [run] = await db
      .select()
      .from(invoiceRun)
      .where(eq(invoiceRun.id, pending))
    expect(run.status).toBe("pending")
    expect(await entriesOf(pending)).toEqual([late])
  })

  it("ignores a draft until it is authorised", async () => {
    for (let d = 2; d <= 4; d++) await addDay(d)
    await addInvoice({
      number: "99-901-I01",
      sentOn: 4,
      days: "3",
      status: "DRAFT",
    })

    await applyReconcile()

    expect(await reconciledRuns()).toHaveLength(0)
  })

  it("rebuilds the runs from a reconciled invoice voided later, and says why a matched invoice is not recorded meanwhile", async () => {
    for (let d = 2; d <= 7; d++) await addDay(d)
    const first = await addInvoice({
      number: "99-901-I01",
      sentOn: 4,
      days: "3",
    })
    const second = await addInvoice({
      number: "99-901-I02",
      sentOn: 7,
      days: "6",
    })
    await applyReconcile()
    await saveReconcileDecision(
      second,
      { kind: "window", from: "2026-03-02", to: "2026-03-07" },
      directorId
    )
    expect((await reconciledRuns()).map((r) => r.xeroInvoiceNumber)).toEqual([
      "99-901-I01",
    ])
    const held = (await reconcileReport(projectId))[0].rows
    expect(
      held.map((r) => [r.number, r.outcome, r.recorded, r.heldBy])
    ).toEqual([
      ["99-901-I01", "flagged", true, null],
      ["99-901-I02", "resolved", false, "99-901-I01"],
    ])

    await db
      .update(xeroInvoice)
      .set({ status: "VOIDED" })
      .where(eq(xeroInvoice.invoiceId, first))
    const result = await applyReconcile()

    expect(result).toMatchObject({ status: "done", recorded: 1, removed: 1 })
    const runs = await reconciledRuns()
    expect(runs.map((r) => r.xeroInvoiceId)).toEqual([second])
    expect(await entriesOf(runs[0].id)).toEqual(ids(2, 3, 4, 5, 6, 7))
    expect(
      (await reconcileReport(projectId))[0].rows.map((r) => [
        r.number,
        r.outcome,
        r.recorded,
        r.heldBy,
      ])
    ).toEqual([
      ["99-901-I01", "skipped", false, null],
      ["99-901-I02", "resolved", true, null],
    ])
    expect(await applyReconcile()).toMatchObject({ recorded: 0, removed: 0 })
  })

  it("rebuilds the runs when an approved invoice is sent after its run was recorded, leaving no entry between windows", async () => {
    for (let d = 2; d <= 7; d++) await addDay(d)
    const afterSend = id(1, 999)
    await db.insert(solidtimeTimeEntry).values({
      id: afterSend,
      userId: ALICE,
      projectId: ST_PROJECT,
      start: new Date("2026-03-04T20:00:00Z"),
      end: new Date("2026-03-04T21:00:00Z"),
      durationSeconds: 3600,
      billable: true,
      type: "work",
      raw: {},
    })
    const first = await addInvoice({
      number: "99-901-I01",
      sentOn: 4,
      days: "3",
    })
    await addInvoice({ number: "99-901-I02", sentOn: 7, days: "3" })
    await db
      .update(xeroInvoice)
      .set({ sentAt: null })
      .where(eq(xeroInvoice.invoiceId, first))
    await applyReconcile()
    const recorded = await reconciledRuns()
    expect(recorded.map((r) => r.cutoffAt.toISOString()).sort()).toEqual([
      "2026-03-04T23:59:59.999Z",
      "2026-03-07T17:00:00.000Z",
    ])

    await db
      .update(xeroInvoice)
      .set({ sentAt: new Date("2026-03-04T17:00:00Z") })
      .where(eq(xeroInvoice.invoiceId, first))
    const result = await applyReconcile()

    expect(result).toMatchObject({ status: "done", recorded: 2, removed: 2 })
    const runs = (await reconciledRuns()).sort(
      (a, b) => a.cutoffAt.getTime() - b.cutoffAt.getTime()
    )
    expect(runs.map((r) => r.cutoffAt.toISOString())).toEqual([
      "2026-03-04T17:00:00.000Z",
      "2026-03-07T17:00:00.000Z",
    ])
    expect(await entriesOf(runs[0].id)).toEqual(ids(2, 3, 4))
    expect(await entriesOf(runs[1].id)).toEqual(
      [afterSend, ...ids(5, 6, 7)].sort()
    )
    expect(await applyReconcile()).toMatchObject({ recorded: 0, removed: 0 })
  })

  it("is busy while another create or reconcile holds the lease", async () => {
    await db.execute(
      sql`insert into sync_lock (id, token, locked_until) values ('invoice', gen_random_uuid(), now() + interval '1 minute')`
    )
    expect(await applyReconcile()).toEqual({ status: "busy" })
  })
})

describe("getInvoicing rounding balance", () => {
  it("counts only invoices in the ledger, at the seconds they billed, and suggests the way back to zero", async () => {
    const { getInvoicing } = await import("@/lib/invoicing-store")
    // 2 to 7 March: a flagged invoice recorded, and a window decision whose time it holds.
    for (let d = 2; d <= 7; d++) await addDay(d)
    await addInvoice({ number: "99-901-I01", sentOn: 4, days: "3" })
    const second = await addInvoice({
      number: "99-901-I02",
      sentOn: 7,
      days: "6",
    })
    await applyReconcile()
    await saveReconcileDecision(
      second,
      { kind: "window", from: "2026-03-02", to: "2026-03-07" },
      directorId
    )
    // An app-made invoice billing 8 hours as 1 day: 0.0667 left unbilled.
    const billed = await addDay(8, { durationSeconds: 8 * 3600 })
    const third = await addInvoice({
      number: "99-901-I03",
      sentOn: 9,
      days: "1",
    })
    const runId = randomUUID()
    await db.insert(invoiceRun).values({
      id: runId,
      projectId,
      windowFrom: new Date("2026-03-07T17:00:00Z"),
      windowTo: new Date("2026-03-09T17:00:00Z"),
      cutoffAt: new Date("2026-03-09T17:00:00Z"),
      status: "created",
      source: "manual",
      xeroInvoiceId: third,
      xeroInvoiceNumber: "99-901-I03",
      totalGbp: "400.00",
    })
    await db
      .insert(invoiceRunEntry)
      .values({ runId, timeEntryId: billed, durationSeconds: 8 * 3600 })
    // Edited after it was invoiced: its rounding stays as billed.
    await db
      .update(solidtimeTimeEntry)
      .set({ durationSeconds: 12 * 3600 })
      .where(eq(solidtimeTimeEntry.id, billed))
    await addInvoice({
      number: "99-901-I04",
      sentOn: 10,
      days: "1",
      status: "DRAFT",
    })
    // 8 unbilled hours: 1.0667 days.
    await addDay(11, { durationSeconds: 8 * 3600 })

    const page = await getInvoicing(new Date("2026-03-12T12:00:00Z"))

    const past = page.pastInvoices.find((p) => p.projectId === projectId)!
    expect(
      past.invoices.map((i) => [i.number, i.outcome, i.heldBy, i.roundingDays])
    ).toEqual([
      ["99-901-I04", "skipped", null, null],
      ["99-901-I03", "recorded", null, "0.0667"],
      ["99-901-I02", "resolved", "99-901-I01", null],
      ["99-901-I01", "flagged", null, null],
    ])
    expect(past.roundingBalanceDays).toBe("0.0667")
    const next = page.projects.find((p) => p.projectId === projectId)!
    expect(next.roundingBalanceDays).toBe("0.0667")
    expect(next.balanceAfterDays).toEqual({
      nearest: "0.1334",
      up: "-0.1166",
      down: "0.1334",
    })
    expect(next.suggested).toBe("up")
  })
})

describe("reconcile_decision", () => {
  let invoiceId: string
  beforeEach(async () => {
    invoiceId = await addInvoice({ number: "99-901-I01", sentOn: 4, days: "3" })
  })

  it("needs both dates for a window, and none for any other kind", async () => {
    await expect(
      db
        .insert(reconcileDecision)
        .values({ xeroInvoiceId: invoiceId, kind: "window" })
    ).rejects.toMatchObject(violates("reconcile_decision_window_dates"))
    await expect(
      db.insert(reconcileDecision).values({
        xeroInvoiceId: invoiceId,
        kind: "window",
        windowFrom: "2026-03-01",
      })
    ).rejects.toMatchObject(violates("reconcile_decision_window_dates"))
    await expect(
      db.insert(reconcileDecision).values({
        xeroInvoiceId: invoiceId,
        kind: "skip",
        windowFrom: "2026-03-01",
        windowTo: "2026-03-02",
      })
    ).rejects.toMatchObject(violates("reconcile_decision_window_dates"))

    await db
      .insert(reconcileDecision)
      .values({ xeroInvoiceId: invoiceId, kind: "lump_sum" })
    await db.delete(reconcileDecision)
    await db.insert(reconcileDecision).values({
      xeroInvoiceId: invoiceId,
      kind: "window",
      windowFrom: "2026-03-01",
      windowTo: "2026-03-02",
    })
  })

  it("refuses a window that ends before it starts, and accepts a single day", async () => {
    await expect(
      db.insert(reconcileDecision).values({
        xeroInvoiceId: invoiceId,
        kind: "window",
        windowFrom: "2026-03-05",
        windowTo: "2026-03-04",
      })
    ).rejects.toMatchObject(violates("reconcile_decision_window_order"))

    await db.insert(reconcileDecision).values({
      xeroInvoiceId: invoiceId,
      kind: "window",
      windowFrom: "2026-03-04",
      windowTo: "2026-03-04",
    })
  })

  it("keeps the decision when the director is deleted, and goes with its invoice", async () => {
    await db.insert(reconcileDecision).values({
      xeroInvoiceId: invoiceId,
      kind: "skip",
      decidedBy: directorId,
    })
    await db.delete(user).where(eq(user.id, directorId))
    const [kept] = await db.select().from(reconcileDecision)
    expect(kept.decidedBy).toBeNull()

    await db.delete(xeroInvoice).where(eq(xeroInvoice.invoiceId, invoiceId))
    expect(await db.select().from(reconcileDecision)).toHaveLength(0)
  })

  it("rejects an answer the schema does not allow before it reaches the database", async () => {
    await expect(
      saveReconcileDecision(
        invoiceId,
        { kind: "window", from: "2026-03-05", to: "2026-03-04" },
        directorId
      )
    ).rejects.toThrow()
    expect(await db.select().from(reconcileDecision)).toHaveLength(0)
  })
})
