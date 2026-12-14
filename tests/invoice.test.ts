import { randomUUID } from "node:crypto"

import { eq, sql } from "drizzle-orm"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

import { db, pool } from "@/db"
import {
  invoiceRun,
  invoiceRunDeferredEntry,
  invoiceRunEntry,
  project,
  projectSolidtime,
  solidtimeTag,
  settings,
  solidtimeMember,
  solidtimeProject,
  solidtimeTimeEntry,
  syncCursor,
  syncLock,
  syncRun,
  user,
  xeroConnection,
  xeroInvoice,
  xeroInvoiceLine,
  xeroItem,
} from "@/db/schema"
import { env } from "@/env"
import { encrypt, parseKey } from "@/lib/crypto"
import { londonDate, runForecast } from "@/lib/forecast"
import { resetThrottle } from "@/lib/xero/client"

vi.hoisted(() => {
  process.env.SOLIDTIME_API_URL = "https://solidtime.example.com"
  process.env.SOLIDTIME_API_TOKEN = "test-token"
  process.env.SOLIDTIME_ORGANIZATION_ID = "org-1"
})

const { createInvoice, previewInvoice } = await import("@/lib/invoice-store")
const { applyReconcileLocked } = await import("@/lib/reconcile-store")
const { loadForecastInput } = await import("@/lib/forecast-store")
const { getSettings } = await import("@/lib/settings-store")
const { retagRun } = await import("@/lib/solidtime/tags")

const id = (kind: number, n: number) =>
  `eeeeeeee-${String(kind).padStart(4, "0")}-4000-8000-${String(n).padStart(12, "0")}`
const ENTRY = (n: number) => id(1, n)
const TENANT = id(2, 1)
const CONTACT = id(3, 1)
const ST_PROJECT = id(4, 1)
const ST_OTHER_PROJECT = id(4, 2)
const ALICE = id(5, 1)
const BOB = id(5, 2)
const ITEM = id(6, 1)

const UNTIL = new Date("2026-06-30T23:00:00Z")
const HOUR = 3600

let projectId: string
let calls: { method: string; url: URL; headers: Headers; body: unknown }[] = []
let xeroInvoices: {
  InvoiceID: string
  InvoiceNumber: string
  Reference: string
  Status: string
}[] = []
let postBehaviour: "ok" | "reject" | "network" | "network-after-create" = "ok"
let patchFailures = 0
let solidtimeTags: { id: string; name: string }[] = []
let entryTags = new Map<string, string[]>()
let entryStarts = new Map<string, Date>()

const posts = () =>
  calls.filter(
    (c) => c.method === "POST" && c.url.pathname.endsWith("/Invoices")
  )
const patches = () => calls.filter((c) => c.method === "PATCH")

function respond(url: URL, init: RequestInit | undefined) {
  const method = init?.method ?? "GET"
  const headers = new Headers(init?.headers)
  const body = init?.body ? JSON.parse(String(init.body)) : undefined
  calls.push({ method, url, headers, body })
  const path = url.pathname

  if (url.host === "api.xero.com") {
    const where = url.searchParams.get("where") ?? ""
    if (path.endsWith("/Items/DAY"))
      return Response.json({
        Items: [
          {
            Code: "DAY",
            IsSold: true,
            SalesDetails: { UnitPrice: 400, TaxType: "OUTPUT2" },
          },
        ],
      })
    if (method === "POST") {
      if (postBehaviour === "reject")
        return Response.json(
          {
            ErrorNumber: 10,
            Type: "ValidationException",
            Message: "A validation exception occurred",
            Elements: [
              {
                InvoiceNumber: body.InvoiceNumber,
                ValidationErrors: [
                  { Message: "The contact could not be found." },
                ],
              },
            ],
          },
          { status: 400 }
        )
      const created = {
        InvoiceID: randomUUID(),
        InvoiceNumber: body.InvoiceNumber,
        Reference: body.Reference,
        Status: "DRAFT",
      }
      if (postBehaviour === "network") throw new TypeError("fetch failed")
      xeroInvoices.push(created)
      if (postBehaviour === "network-after-create")
        throw new TypeError("fetch failed")
      return Response.json({ Invoices: [created] })
    }
    const prefix = /StartsWith\("(.+)"\)/.exec(where)?.[1]
    const reference = /Reference=="(.+)"/.exec(where)?.[1]
    return Response.json({
      Invoices: xeroInvoices.filter((i) =>
        prefix
          ? i.InvoiceNumber.toUpperCase().startsWith(prefix)
          : i.Reference === reference
      ),
      pagination: { pageCount: 1 },
    })
  }

  if (path.endsWith("/tags")) {
    if (method === "POST") {
      const tag = { id: `tag-${body.name}`, name: body.name }
      solidtimeTags.push(tag)
      return Response.json({ data: tag })
    }
    return Response.json({ data: solidtimeTags, meta: { last_page: 1 } })
  }
  if (path.endsWith("/time-entries")) {
    if (method === "PATCH") {
      if (patchFailures > 0) {
        patchFailures--
        return new Response("boom", { status: 500 })
      }
      for (const entryId of body.ids) entryTags.set(entryId, body.changes.tags)
      return Response.json({ success: body.ids, error: [] })
    }
    const from = new Date(url.searchParams.get("start")!)
    const listed = [...entryTags].filter(
      ([entryId]) => entryStarts.get(entryId)! >= from
    )
    return Response.json({
      data: listed.map(([entryId, tags]) => ({ id: entryId, tags })),
      meta: { total: listed.length },
    })
  }
  return new Response("unexpected", { status: 500 })
}

const stubFetch = vi.fn(async (input: string | URL, init?: RequestInit) =>
  respond(new URL(String(input)), init)
)

type EntryOptions = {
  start: string
  seconds?: number
  billable?: boolean
  running?: boolean
  userId?: string
  projectId?: string
}
let entryCount = 0
async function addEntry(o: EntryOptions) {
  const entryId = ENTRY(++entryCount)
  const start = new Date(o.start)
  const seconds = o.seconds ?? HOUR
  await db.insert(solidtimeTimeEntry).values({
    id: entryId,
    userId: o.userId ?? ALICE,
    projectId: o.projectId ?? ST_PROJECT,
    start,
    end: o.running ? null : new Date(start.getTime() + seconds * 1000),
    durationSeconds: o.running ? 0 : seconds,
    billable: o.billable ?? true,
    type: "work",
    raw: {},
  })
  entryTags.set(entryId, [])
  entryStarts.set(entryId, start)
  return entryId
}

/** A run and its entries recorded straight into the ledger, as an earlier invoice. */
async function addRun(o: {
  cutoffAt: string
  number: string
  windowFrom?: string
  entryIds?: string[]
  xeroInvoiceId?: string
}) {
  const runId = randomUUID()
  await db.insert(invoiceRun).values({
    id: runId,
    projectId,
    windowFrom: new Date(o.windowFrom ?? "2026-01-01T00:00:00Z"),
    windowTo: new Date(o.cutoffAt),
    cutoffAt: new Date(o.cutoffAt),
    status: "created",
    source: "scheduled",
    xeroInvoiceId: o.xeroInvoiceId ?? randomUUID(),
    xeroInvoiceNumber: o.number,
    totalGbp: "100.00",
  })
  if (o.entryIds?.length)
    await db.insert(invoiceRunEntry).values(
      o.entryIds.map((timeEntryId) => ({
        runId,
        timeEntryId,
        durationSeconds: HOUR,
      }))
    )
  return runId
}

/** An authorised invoice billing, by default, far more days than were tracked, so the reconcile flags it. */
async function addXeroInvoice(
  number: string,
  date: string,
  invoiceId: string = randomUUID(),
  days = "50"
) {
  await db.insert(xeroInvoice).values({
    invoiceId,
    type: "ACCREC",
    invoiceNumber: number,
    date,
    status: "AUTHORISED",
    raw: {},
  })
  await db.insert(xeroInvoiceLine).values({
    lineItemId: randomUUID(),
    invoiceId,
    itemCode: "DAY",
    quantity: days,
  })
  return invoiceId
}

const addItem = (code: string, salesUnitPrice = "400.0000") =>
  db.insert(xeroItem).values({
    itemId: randomUUID(),
    code,
    isSold: true,
    salesUnitPrice,
    raw: {},
  })

const fresh = () => previewInvoice(projectId, UNTIL)
const kinds = (p: Awaited<ReturnType<typeof fresh>>) =>
  p.problems.map((x) => x.kind)

async function createNow() {
  const preview = await fresh()
  return createInvoice(projectId, UNTIL, preview.fingerprint, {
    source: "scheduled",
  })
}

const runs = () => db.select().from(invoiceRun)
const runRows = () => db.select().from(invoiceRunEntry)

beforeEach(async () => {
  await db.execute(
    sql`truncate invoice_run, invoice_run_entry, project, project_solidtime, solidtime_time_entry, solidtime_tag, solidtime_member, solidtime_project, xero_connection, xero_item, xero_invoice, xero_invoice_line, sync_cursor, sync_run, sync_lock, settings, "user" restart identity cascade`
  )
  entryCount = 0
  calls = []
  xeroInvoices = []
  postBehaviour = "ok"
  patchFailures = 0
  solidtimeTags = []
  entryTags = new Map()
  entryStarts = new Map()
  stubFetch.mockClear()
  resetThrottle()
  vi.stubGlobal("fetch", stubFetch)

  const key = parseKey(env.TOKEN_ENCRYPTION_KEY!)
  await db.insert(xeroConnection).values({
    tenantId: TENANT,
    tenantName: "Demo Co",
    refreshTokenEnc: encrypt("refresh", key),
    accessTokenEnc: encrypt("access", key),
    accessTokenExpiresAt: new Date(Date.now() + 30 * 60_000),
    scopes: "openid accounting.invoices accounting.contacts.read",
  })
  await db
    .insert(settings)
    .values({ key: "forecast_start_date", value: "2026-01-01" })
  const [p] = await db
    .insert(project)
    .values({
      code: "99-901",
      name: "Example Build",
      xeroContactId: CONTACT,
      chargeRateGbp: "400.00",
      xeroItemCode: "DAY",
      paymentTermsDays: 30,
    })
    .returning({ id: project.id })
  projectId = p.id
  await db.insert(solidtimeProject).values([
    { id: ST_PROJECT, name: "Build", raw: { billable_rate: 5333 } },
    { id: ST_OTHER_PROJECT, name: "Other", raw: {} },
  ])
  await db
    .insert(projectSolidtime)
    .values({ solidtimeProjectId: ST_PROJECT, projectId })
  await db.insert(solidtimeMember).values([
    { id: id(7, 1), userId: ALICE, name: "Alice Example", raw: {} },
    { id: id(7, 2), userId: BOB, name: "Bob Example", raw: {} },
  ])
  await db.insert(xeroItem).values({
    itemId: ITEM,
    code: "DAY",
    isSold: true,
    salesUnitPrice: "400.0000",
    raw: {},
  })
  await db
    .insert(syncCursor)
    .values({ resource: "invoices", lastCompletedAt: new Date() })
  await db
    .insert(syncRun)
    .values({ trigger: "cron", resource: "solidtime", finishedAt: new Date() })
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
})

describe("previewInvoice: prepaid time and tags", () => {
  it("leaves out a prepaid Solidtime project's time", async () => {
    await db
      .insert(projectSolidtime)
      .values({
        solidtimeProjectId: ST_OTHER_PROJECT,
        projectId,
        prepaid: true,
      })
    const billed = await addEntry({ start: "2026-03-15T09:00:00Z" })
    await addEntry({
      start: "2026-03-15T11:00:00Z",
      projectId: ST_OTHER_PROJECT,
    })

    expect((await fresh()).entries.map((e) => e.id)).toEqual([billed])
  })

  it("bills an entry tagged with the number it will take, even one before the window", async () => {
    await addRun({ cutoffAt: "2026-03-10T17:00:00Z", number: "99-901-I01" })
    const tagged = await addEntry({ start: "2026-03-09T09:00:00Z" })
    await db.insert(solidtimeTag).values({ id: id(8, 1), name: "99-901-I02" })
    await db
      .update(solidtimeTimeEntry)
      .set({ raw: { tags: [id(8, 1)] } })
      .where(eq(solidtimeTimeEntry.id, tagged))

    const preview = await fresh()

    expect(preview.invoiceNumber).toBe("99-901-I02")
    expect(preview.entries.map((e) => e.id)).toEqual([tagged])
    expect(preview.carriedOver).toBe(0)
  })

  it("leaves out late time that is prepaid or tagged for another invoice", async () => {
    await db.insert(projectSolidtime).values({
      solidtimeProjectId: ST_OTHER_PROJECT,
      projectId,
      prepaid: true,
    })
    await addRun({ cutoffAt: "2026-03-10T17:00:00Z", number: "99-901-I01" })
    await db.insert(solidtimeTag).values([
      { id: id(8, 1), name: "99-901-i01" },
      { id: id(8, 2), name: "99-901-I07" },
      { id: id(8, 3), name: "99-901-Internal" },
    ])
    const tagWith = (entryId: string, tagId: string) =>
      db
        .update(solidtimeTimeEntry)
        .set({ raw: { tags: [tagId] } })
        .where(eq(solidtimeTimeEntry.id, entryId))
    const past = await addEntry({ start: "2026-03-09T09:00:00Z" })
    await tagWith(past, id(8, 1))
    const unraised = await addEntry({ start: "2026-03-09T10:00:00Z" })
    await tagWith(unraised, id(8, 2))
    const ordinary = await addEntry({ start: "2026-03-09T11:00:00Z" })
    await tagWith(ordinary, id(8, 3))
    await addEntry({
      start: "2026-03-09T12:00:00Z",
      projectId: ST_OTHER_PROJECT,
    })

    const preview = await fresh()

    expect(preview.entries.map((e) => e.id)).toEqual([ordinary])
    expect(preview.carriedOver).toBe(1)
  })

  it("bills an entry tagged for the next number though logged in a past invoice's window, which the reconcile leaves alone", async () => {
    const matched = await addEntry({
      start: "2026-03-12T09:00:00Z",
      seconds: 7.5 * HOUR,
    })
    const tagged = await addEntry({
      start: "2026-03-13T09:00:00Z",
      seconds: HOUR / 4,
    })
    const pastInvoice = await addXeroInvoice(
      "99-901-I01",
      "2026-03-14",
      randomUUID(),
      "1"
    )
    await db.insert(solidtimeTag).values({ id: id(8, 1), name: "99-901-i02" })
    await db
      .update(solidtimeTimeEntry)
      .set({ raw: { tags: [id(8, 1)] } })
      .where(eq(solidtimeTimeEntry.id, tagged))

    const preview = await fresh()
    await applyReconcileLocked()

    expect(preview.invoiceNumber).toBe("99-901-I02")
    expect(preview.entries.map((e) => e.id)).toEqual([tagged])
    const [run] = await runs()
    expect(run.xeroInvoiceId).toBe(pastInvoice)
    expect((await runRows()).map((r) => r.timeEntryId)).toEqual([matched])
  })

  it("rebuilds a past invoice's run once an entry on it is tagged for the next number, so the draft bills it", async () => {
    const matched = await addEntry({
      start: "2026-03-12T09:00:00Z",
      seconds: 7.5 * HOUR,
    })
    const retagged = await addEntry({
      start: "2026-03-13T09:00:00Z",
      seconds: HOUR / 4,
    })
    await addXeroInvoice("99-901-I01", "2026-03-14", randomUUID(), "1")
    await applyReconcileLocked()
    expect((await runRows()).map((r) => r.timeEntryId).sort()).toEqual(
      [matched, retagged].sort()
    )
    await db.insert(solidtimeTag).values({ id: id(8, 1), name: "99-901-I02" })
    await db
      .update(solidtimeTimeEntry)
      .set({ raw: { tags: [id(8, 1)] } })
      .where(eq(solidtimeTimeEntry.id, retagged))

    expect(await applyReconcileLocked()).toEqual({ recorded: 1, removed: 1 })

    expect((await runRows()).map((r) => r.timeEntryId)).toEqual([matched])
    expect((await fresh()).entries.map((e) => e.id)).toEqual([retagged])
    expect(await applyReconcileLocked()).toEqual({ recorded: 0, removed: 0 })
  })
})

describe("previewInvoice: the window", () => {
  it("bills every finished unbilled entry after the later of the last run and the last Xero invoice", async () => {
    // Started before an invoice outside the ledger, which may have billed them.
    const lateOne = await addEntry({ start: "2026-03-09T09:00:00Z" })
    const lateTwo = await addEntry({ start: "2026-03-12T09:00:00Z" })
    const before = await addEntry({ start: "2026-03-02T09:00:00Z" })
    const included = await addEntry({ start: "2026-03-15T09:00:00Z" })
    const notBillable = await addEntry({
      start: "2026-03-16T09:00:00Z",
      billable: false,
    })
    const billed = await addEntry({ start: "2026-03-18T09:00:00Z" })
    await addEntry({ start: "2026-03-17T09:00:00Z", running: true })
    await addEntry({ start: "2026-07-01T09:00:00Z" })
    await addEntry({
      start: "2026-03-20T09:00:00Z",
      projectId: ST_OTHER_PROJECT,
    })
    await addRun({
      cutoffAt: "2026-03-10T12:00:00Z",
      number: "99-901-I01",
      entryIds: [before, billed],
    })
    await addXeroInvoice("99-901-I02", "2026-03-14")
    await addXeroInvoice("99-902-I09", "2026-03-30")

    const preview = await fresh()

    expect(preview.entries.map((e) => e.id).sort()).toEqual(
      [included, notBillable].sort()
    )
    expect(preview.window.from).toBe("2026-03-14T23:59:59.999Z")
    expect(preview.warnings).toEqual([
      expect.objectContaining({ kind: "flagged_invoices", count: 1 }),
      expect.objectContaining({ kind: "timer_running" }),
    ])
    expect(preview.entries.map((e) => e.id)).not.toContain(lateOne)
    expect(preview.entries.map((e) => e.id)).not.toContain(lateTwo)
    expect(preview.invoiceNumber).toBe("99-901-I03")
    expect(stubFetch).not.toHaveBeenCalled()
  })

  it("bills time logged after an invoice passed for work earlier that day, once", async () => {
    const billed = await addEntry({ start: "2026-03-10T09:00:00Z" })
    await addRun({
      windowFrom: "2026-03-09T18:00:00Z",
      cutoffAt: "2026-03-10T18:00:00Z",
      number: "99-901-I01",
      entryIds: [billed],
    })
    // Typed into Solidtime after the 18:00 invoice, for work at 10:00.
    const late = await addEntry({ start: "2026-03-10T10:00:00Z" })
    const after = await addEntry({ start: "2026-03-11T09:00:00Z" })

    const preview = await fresh()
    expect(preview.window.from).toBe("2026-03-10T18:00:00.000Z")
    expect(preview.entries.map((e) => e.id).sort()).toEqual(
      [late, after].sort()
    )
    expect(preview.carriedOver).toBe(1)
    // Two hours at 7.5 a day: the late hour counts towards the exact days.
    expect(preview.exactDays).toBe("0.2667")

    const result = await createNow()
    expect(result.ok).toBe(true)
    const next = await fresh()
    expect(next.entries).toEqual([])
    const rows = await runRows()
    expect(rows.filter((r) => r.timeEntryId === late)).toHaveLength(1)
  })

  it("bills time logged before a first invoice's earliest entry, back to the forecast start", async () => {
    await addEntry({ start: "2026-02-03T09:00:00Z" })
    expect((await createNow()).ok).toBe(true)
    const late = await addEntry({ start: "2026-02-02T09:00:00Z" })
    const beforeStart = await addEntry({ start: "2025-12-31T09:00:00Z" })

    const preview = await fresh()

    expect(preview.entries.map((e) => e.id)).toEqual([late])
    expect(preview.entries.map((e) => e.id)).not.toContain(beforeStart)
  })

  it("starts after a reconciled invoice, and warns how many invoices are flagged", async () => {
    const before = await addEntry({ start: "2026-03-05T09:00:00Z" })
    const after = await addEntry({ start: "2026-03-21T09:00:00Z" })
    const reconciled = await addRun({
      cutoffAt: "2026-03-20T12:00:00Z",
      number: "99-901-I02",
      entryIds: [before],
    })
    await db
      .update(invoiceRun)
      .set({ source: "reconciled" })
      .where(eq(invoiceRun.id, reconciled))
    await addXeroInvoice("99-901-I01", "2026-03-10")
    await addXeroInvoice("99-901-I03", "2026-03-12")

    const preview = await fresh()

    expect(preview.window.from).toBe("2026-03-20T12:00:00.000Z")
    expect(preview.entries.map((e) => e.id)).toEqual([after])
    expect(preview.warnings).toEqual([
      expect.objectContaining({ kind: "flagged_invoices", count: 2 }),
    ])
    expect(preview.invoiceNumber).toBe("99-901-I04")
  })

  it("does not warn about an invoice the ledger already holds, even when it no longer matches", async () => {
    const invoiceId = await addXeroInvoice("99-901-I01", "2026-03-10")
    const reconciled = await addRun({
      cutoffAt: "2026-03-10T23:59:59.999Z",
      number: "99-901-I01",
      xeroInvoiceId: invoiceId,
    })
    await db
      .update(invoiceRun)
      .set({ source: "reconciled" })
      .where(eq(invoiceRun.id, reconciled))

    const preview = await fresh()

    expect(preview.warnings).toEqual([])
  })

  it("starts after the last run when that is later than the last invoice", async () => {
    const billed = await addEntry({ start: "2026-03-15T09:00:00Z" })
    const later = await addEntry({ start: "2026-03-21T09:00:00Z" })
    await addRun({
      cutoffAt: "2026-03-20T12:00:00Z",
      number: "99-901-I01",
      entryIds: [billed],
    })
    await addXeroInvoice("99-901-I02", "2026-03-14")

    const preview = await fresh()

    expect(preview.entries.map((e) => e.id)).toEqual([later])
    expect(stubFetch).not.toHaveBeenCalled()
  })

  it("cuts off at a run's exact cutoff once its own draft has synced from Xero", async () => {
    const sameDay = await addEntry({ start: "2026-03-10T15:00:00Z" })
    const runId = await addRun({
      cutoffAt: "2026-03-10T12:00:00Z",
      number: "99-901-I01",
    })
    const [run] = await db
      .select({ xeroId: invoiceRun.xeroInvoiceId })
      .from(invoiceRun)
      .where(eq(invoiceRun.id, runId))
    await addXeroInvoice("99-901-I01", "2026-03-10", run.xeroId!)

    const preview = await fresh()

    expect(preview.window.from).toBe("2026-03-10T12:00:00.000Z")
    expect(preview.entries.map((e) => e.id)).toEqual([sameDay])
  })

  it("cuts at the end of the day of an outside invoice reusing a run's number", async () => {
    await addRun({ cutoffAt: "2026-03-10T12:00:00Z", number: "99-901-I01" })
    await addXeroInvoice("99-901-I01", "2026-03-14")

    const preview = await fresh()

    expect(preview.window.from).toBe("2026-03-14T23:59:59.999Z")
  })

  it("flags a matching outside invoice reusing a deleted draft's number, and offers none of its time", async () => {
    await addEntry({ start: "2026-03-12T09:00:00Z", seconds: 7.5 * HOUR })
    const after = await addEntry({ start: "2026-03-16T09:00:00Z" })
    await addRun({ cutoffAt: "2026-03-10T12:00:00Z", number: "99-901-I01" })
    await addXeroInvoice("99-901-I01", "2026-03-14", randomUUID(), "1")

    const preview = await fresh()

    expect(preview.entries.map((e) => e.id)).toEqual([after])
    expect(preview.window.from).toBe("2026-03-14T23:59:59.999Z")
    expect(preview.warnings).toEqual([
      expect.objectContaining({ kind: "flagged_invoices", count: 1 }),
    ])
  })

  it("bills late time in an app window that a later reconciled invoice follows, but not inside that invoice's window", async () => {
    await addRun({
      windowFrom: "2026-01-31T18:00:00Z",
      cutoffAt: "2026-02-28T18:00:00Z",
      number: "99-901-I01",
    })
    const reconciled = await addRun({
      windowFrom: "2026-02-28T18:00:00Z",
      cutoffAt: "2026-03-10T18:00:00Z",
      number: "99-901-I02",
    })
    await db
      .update(invoiceRun)
      .set({ source: "reconciled" })
      .where(eq(invoiceRun.id, reconciled))
    const late = await addEntry({ start: "2026-02-10T09:00:00Z" })
    await addEntry({ start: "2026-03-05T09:00:00Z" })

    const preview = await fresh()

    expect(preview.entries.map((e) => e.id)).toEqual([late])
  })

  it("bills late time only from the app's own runs, never from reconciled history", async () => {
    const history = await addEntry({ start: "2026-03-05T09:00:00Z" })
    const late = await addEntry({ start: "2026-03-15T09:00:00Z" })
    const reconciled = await addRun({
      windowFrom: "1970-01-01T00:00:00Z",
      cutoffAt: "2026-03-10T12:00:00Z",
      number: "99-901-I01",
    })
    await db
      .update(invoiceRun)
      .set({ source: "reconciled" })
      .where(eq(invoiceRun.id, reconciled))

    expect((await fresh()).entries.map((e) => e.id)).toEqual([late])

    await addRun({
      windowFrom: "2026-03-10T12:00:00Z",
      cutoffAt: "2026-03-20T12:00:00Z",
      number: "99-901-I02",
    })

    const preview = await fresh()

    expect(preview.entries.map((e) => e.id)).toEqual([late])
    expect(preview.entries.map((e) => e.id)).not.toContain(history)
  })

  it("leaves out the time of a matched invoice the reconcile has yet to record", async () => {
    await addEntry({ start: "2026-03-12T09:00:00Z", seconds: 7.5 * HOUR })
    const after = await addEntry({ start: "2026-03-16T09:00:00Z" })
    await addXeroInvoice("99-901-I01", "2026-03-14", randomUUID(), "1")

    const preview = await fresh()

    expect(preview.entries.map((e) => e.id)).toEqual([after])
    expect(preview.warnings).toEqual([])
  })

  it("opens a first invoice's window just before its earliest entry, and tags from that day", async () => {
    await addEntry({ start: "2026-02-03T10:00:00Z" })
    await addEntry({ start: "2026-02-05T09:00:00Z" })
    await db.update(project).set({
      invoiceTagTemplate: "{number} {start:2006-01-02}-{end:2006-01-02}",
    })

    const preview = await fresh()
    await createNow()

    expect(preview.window.from).toBe("2026-02-03T09:59:59.999Z")
    const [run] = await runs()
    expect(run.windowFrom).toEqual(new Date("2026-02-03T09:59:59.999Z"))
    expect(solidtimeTags.map((t) => t.name)).toEqual([
      "99-901-I01 2026-02-03-2026-07-01",
    ])
    const listed = calls.find(
      (c) => c.method === "GET" && c.url.pathname.endsWith("/time-entries")
    )
    expect(listed?.url.searchParams.get("start")).toMatch(
      /^2026-02-03T09:59:59/
    )
  })

  it("ignores a run that is not created or tagged, and begins at the forecast start with neither", async () => {
    const early = await addEntry({ start: "2026-01-05T09:00:00Z" })
    await addEntry({ start: "2025-12-31T09:00:00Z" })
    await db.insert(invoiceRun).values({
      projectId,
      windowFrom: new Date("2026-01-01T00:00:00Z"),
      windowTo: new Date("2026-06-01T00:00:00Z"),
      cutoffAt: new Date("2026-06-01T00:00:00Z"),
      status: "pending",
      source: "scheduled",
      totalGbp: "1.00",
    })

    const preview = await fresh()

    expect(preview.entries.map((e) => e.id)).toEqual([early])
    expect(preview.invoiceNumber).toBe("99-901-I01")
  })

  it("prices the days, the Solidtime total and the difference", async () => {
    await addEntry({ start: "2026-03-02T09:00:00Z", seconds: 7.5 * HOUR })

    const preview = await fresh()

    expect(preview).toMatchObject({
      totalDays: "1.0000",
      totalGbp: "400.00",
      solidtimeTotalGbp: "399.98",
      differenceGbp: "0.02",
      dueDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    })
    expect(preview.lines).toEqual([
      expect.objectContaining({
        description: "Example Build",
        days: "1.0000",
        totalGbp: "400.00",
      }),
    ])
  })

  it("bills one line per person, and caps the days", async () => {
    await db
      .update(project)
      .set({ invoiceLineSplit: "member", maxDaysPerInvoice: "1.5" })
      .where(eq(project.id, projectId))
    await addEntry({ start: "2026-03-02T09:00:00Z", seconds: 15 * HOUR })
    await addEntry({
      start: "2026-03-03T09:00:00Z",
      seconds: 7.5 * HOUR,
      userId: BOB,
    })

    const preview = await fresh()

    expect(preview.lines.map((l) => [l.description, l.days])).toEqual([
      ["Alice Example", "1.0000"],
      ["Bob Example", "0.5000"],
    ])
    expect(preview.totalDays).toBe("1.5000")
    expect(preview.entries).toHaveLength(2)
    // The cap cuts 3 days to 1.5, but only rounding counts towards the balance.
    expect(preview.exactDays).toBe("3.0000")
    expect(
      preview.roundings.map((o) => [o.direction, o.totalDays, o.roundingDays])
    ).toEqual([
      ["nearest", "1.5000", "0.0000"],
      ["up", "1.5000", "0.0000"],
      ["down", "1.5000", "0.0000"],
    ])
  })
})

describe("the forecast's next invoice", () => {
  it("bills the days the invoice preview would", async () => {
    const today = londonDate(new Date())
    const billed = await addEntry({ start: "2026-03-05T09:00:00Z" })
    // Before the forecast start: never billed.
    await addEntry({ start: "2025-12-31T09:00:00Z" })
    // Logged late, inside the run's window: billed next.
    await addEntry({ start: "2026-03-09T09:00:00Z", seconds: 3.75 * HOUR })
    // Logged late but tagged for another invoice: never billed here.
    const tagged = await addEntry({ start: "2026-03-09T10:00:00Z" })
    await db.insert(solidtimeTag).values({ id: id(9, 1), name: "99-901-I05" })
    await db
      .update(solidtimeTimeEntry)
      .set({ raw: { tags: [id(9, 1)] } })
      .where(eq(solidtimeTimeEntry.id, tagged))
    // Tagged for the next number: billed whenever logged, prepaid or not.
    await db.insert(projectSolidtime).values({
      solidtimeProjectId: ST_OTHER_PROJECT,
      projectId,
      prepaid: true,
    })
    await db.insert(solidtimeTag).values({ id: id(9, 2), name: "99-901-I02" })
    for (const o of [
      { start: "2025-12-30T09:00:00Z" },
      { start: "2026-03-12T09:00:00Z", projectId: ST_OTHER_PROJECT },
    ]) {
      const next = await addEntry({ ...o, seconds: 3.75 * HOUR })
      await db
        .update(solidtimeTimeEntry)
        .set({ raw: { tags: [id(9, 2)] } })
        .where(eq(solidtimeTimeEntry.id, next))
    }
    await addEntry({ start: "2026-03-15T09:00:00Z", seconds: 7.5 * HOUR })
    await addEntry({ start: "2026-03-16T09:00:00Z", seconds: 3.75 * HOUR })
    await addEntry({ start: "2026-03-17T09:00:00Z", running: true })
    await addRun({
      windowFrom: "2026-03-04T12:00:00Z",
      cutoffAt: "2026-03-10T12:00:00Z",
      number: "99-901-I01",
      entryIds: [billed],
      xeroInvoiceId: await addXeroInvoice("99-901-I01", "2026-03-10"),
    })
    await db
      .update(project)
      .set({ invoiceAnchorDate: null, extraInvoiceDates: [today] })
      .where(eq(project.id, projectId))
    await db.insert(settings).values({
      key: "bank_account_roles",
      value: { [id(8, 1)]: "operating" },
    })

    const preview = await previewInvoice(projectId, new Date())
    const input = await loadForecastInput(await getSettings(), today)
    const result = runForecast(input!)
    if (result.blocked) throw new Error("blocked")
    const next = result.invoices.find(
      (i) => i.projectId === projectId && i.status === "forecast"
    )

    expect(preview.totalDays).toBe("3.0000")
    expect(preview.carriedOver).toBe(1)
    expect(next).toMatchObject({
      status: "forecast",
      trackedDays: preview.totalDays,
    })
  })

  it("keeps a run's time in the next invoice until the sync brings its draft", async () => {
    const today = londonDate(new Date())
    const synced = await addEntry({ start: "2026-03-05T09:00:00Z" })
    const drafted = await addEntry({
      start: "2026-03-15T09:00:00Z",
      seconds: 7.5 * HOUR,
    })
    await addEntry({ start: "2026-03-16T09:00:00Z", seconds: 3.75 * HOUR })
    await addRun({
      cutoffAt: "2026-03-10T12:00:00Z",
      number: "99-901-I01",
      entryIds: [synced],
      xeroInvoiceId: await addXeroInvoice("99-901-I01", "2026-03-10"),
    })
    await addRun({
      cutoffAt: "2026-03-15T18:00:00Z",
      number: "99-901-I02",
      entryIds: [drafted],
    })
    await db
      .update(project)
      .set({ invoiceAnchorDate: null, extraInvoiceDates: [today] })
      .where(eq(project.id, projectId))
    await db.insert(settings).values({
      key: "bank_account_roles",
      value: { [id(8, 1)]: "operating" },
    })

    const input = await loadForecastInput(await getSettings(), today)
    const result = runForecast(input!)
    if (result.blocked) throw new Error("blocked")
    const next = result.invoices.find(
      (i) => i.projectId === projectId && i.status === "forecast"
    )

    expect(next).toMatchObject({ status: "forecast", trackedDays: "1.5000" })
  })

  it("bills a timer an earlier run left running, as the preview does", async () => {
    const today = londonDate(new Date())
    const billed = await addEntry({ start: "2026-03-05T09:00:00Z" })
    const timer = await addEntry({
      start: "2026-03-10T09:00:00Z",
      seconds: 3.75 * HOUR,
    })
    const runId = await addRun({
      cutoffAt: "2026-03-10T12:00:00Z",
      number: "99-901-I01",
      entryIds: [billed],
      xeroInvoiceId: await addXeroInvoice("99-901-I01", "2026-03-10"),
    })
    await db.insert(invoiceRunDeferredEntry).values({
      runId,
      timeEntryId: timer,
      userId: ALICE,
      startedAt: new Date("2026-03-10T09:00:00Z"),
    })
    await addEntry({ start: "2026-03-15T09:00:00Z", seconds: 7.5 * HOUR })
    await db
      .update(project)
      .set({ invoiceAnchorDate: null, extraInvoiceDates: [today] })
      .where(eq(project.id, projectId))
    await db.insert(settings).values({
      key: "bank_account_roles",
      value: { [id(8, 1)]: "operating" },
    })

    const preview = await previewInvoice(projectId, new Date())
    const input = await loadForecastInput(await getSettings(), today)
    const result = runForecast(input!)
    if (result.blocked) throw new Error("blocked")
    const next = result.invoices.find(
      (i) => i.projectId === projectId && i.status === "forecast"
    )

    expect(preview.carriedOver).toBe(1)
    expect(preview.totalDays).toBe("1.5000")
    expect(next).toMatchObject({
      status: "forecast",
      trackedDays: preview.totalDays,
    })
  })
})

describe("previewInvoice: blocking problems", () => {
  beforeEach(async () => {
    await addEntry({ start: "2026-03-02T09:00:00Z" })
  })

  it("has none for a clean project, and sends no request", async () => {
    const preview = await fresh()
    expect(preview.problems).toEqual([])
    expect(stubFetch).not.toHaveBeenCalled()
  })

  const setProject = (values: Partial<typeof project.$inferInsert>) =>
    db.update(project).set(values).where(eq(project.id, projectId))

  it.each([
    [
      "no Xero connection",
      "no_xero_connection",
      () => db.delete(xeroConnection),
    ],
    [
      "a connection without the write scope",
      "missing_write_scope",
      () =>
        db
          .update(xeroConnection)
          .set({ scopes: "accounting.invoices.read accounting.contacts.read" }),
    ],
    [
      "an inactive project",
      "project_inactive",
      () => setProject({ active: false }),
    ],
    [
      "an internal project",
      "project_internal",
      () => setProject({ kind: "internal" }),
    ],
    ["no code", "missing_code", () => setProject({ code: null })],
    [
      "no contact",
      "missing_contact",
      () => setProject({ xeroContactId: null }),
    ],
    ["no rate", "missing_rate", () => setProject({ chargeRateGbp: null })],
    [
      "no item and none at the rate",
      "missing_item",
      () =>
        Promise.all([
          setProject({ xeroItemCode: null }),
          db.update(xeroItem).set({ salesUnitPrice: "425.0000" }),
        ]),
    ],
    [
      "no item and several at the rate",
      "item_ambiguous",
      () =>
        Promise.all([setProject({ xeroItemCode: null }), addItem("DAY-TWIN")]),
    ],
    [
      "no item and a latest invoice billing several items",
      "several_items",
      async () => {
        await setProject({ xeroItemCode: null })
        const invoiceId = await addXeroInvoice("99-901-I01", "2026-02-27")
        await db.insert(xeroInvoiceLine).values({
          lineItemId: randomUUID(),
          invoiceId,
          itemCode: "DAY-TWIN",
          quantity: "1",
        })
      },
    ],
    [
      "an item Xero does not have",
      "item_not_in_xero",
      () => db.delete(xeroItem),
    ],
    [
      "an item that is not sold",
      "item_not_sold",
      () => db.update(xeroItem).set({ isSold: false }),
    ],
    [
      "an item at another price",
      "item_price_differs",
      () => db.update(xeroItem).set({ salesUnitPrice: "425.0000" }),
    ],
    ["no entries", "no_entries", () => db.delete(solidtimeTimeEntry)],
    [
      "a sync older than today",
      "sync_stale",
      () =>
        db
          .update(syncCursor)
          .set({ lastCompletedAt: new Date(Date.now() - 3 * 86_400_000) }),
    ],
    [
      "a Solidtime sync older than today",
      "sync_stale",
      () =>
        db
          .update(syncRun)
          .set({ finishedAt: new Date(Date.now() - 3 * 86_400_000) }),
    ],
    [
      "a tag template it cannot render",
      "invalid_tag_template",
      () => setProject({ invoiceTagTemplate: "{number} {client}" }),
    ],
  ] as const)("blocks on %s", async (_name, kind, break_) => {
    await break_()

    const preview = await fresh()

    expect(kinds(preview)).toContain(kind)
    expect(stubFetch).not.toHaveBeenCalled()
  })
})

describe("previewInvoice: the item", () => {
  beforeEach(async () => {
    await db.update(project).set({ xeroItemCode: null })
    await addEntry({ start: "2026-03-02T09:00:00Z" })
  })

  it("uses the one sold item at the charge rate for a project with no invoices", async () => {
    const preview = await fresh()

    expect(preview).toMatchObject({ itemCode: "DAY", itemSource: "rate" })
    expect(preview.problems).toEqual([])
  })

  it("prefers the latest invoice's item when it is still at the rate", async () => {
    await addItem("DAY-TWIN")
    const invoiceId = await addXeroInvoice("99-901-I01", "2026-02-27")
    await db
      .update(xeroInvoiceLine)
      .set({ itemCode: "DAY-TWIN" })
      .where(eq(xeroInvoiceLine.invoiceId, invoiceId))

    expect(await fresh()).toMatchObject({
      itemCode: "DAY-TWIN",
      itemSource: "last_invoice",
    })
  })

  it("moves to the item at the new rate when the latest invoice's item is at the old one", async () => {
    await addItem("DAY-OLD", "300.0000")
    const invoiceId = await addXeroInvoice("99-901-I01", "2026-02-27")
    await db
      .update(xeroInvoiceLine)
      .set({ itemCode: "DAY-OLD" })
      .where(eq(xeroInvoiceLine.invoiceId, invoiceId))

    expect(await fresh()).toMatchObject({ itemCode: "DAY", itemSource: "rate" })
  })

  describe("which invoice is the latest", () => {
    const billing = async (
      number: string,
      date: string | null,
      itemCode: string | null,
      set: Partial<typeof xeroInvoice.$inferInsert> = {}
    ) => {
      const invoiceId = await addXeroInvoice(number, date ?? "2026-01-01")
      await db
        .update(xeroInvoiceLine)
        .set({ itemCode })
        .where(eq(xeroInvoiceLine.invoiceId, invoiceId))
      await db
        .update(xeroInvoice)
        .set({ date, ...set })
        .where(eq(xeroInvoice.invoiceId, invoiceId))
    }

    beforeEach(async () => {
      await addItem("DAY-TWIN")
      await addItem("DAY-OTHER")
      await billing("99-901-I01", "2026-02-01", "DAY-TWIN")
    })

    const expectTwin = async () =>
      expect(await fresh()).toMatchObject({
        itemCode: "DAY-TWIN",
        itemSource: "last_invoice",
      })

    it.each(["VOIDED", "DELETED"])(
      "skips a newer %s invoice",
      async (status) => {
        await billing("99-901-I02", "2026-02-27", "DAY-OTHER", { status })

        await expectTwin()
      }
    )

    it("skips a newer bill that is not a sales invoice", async () => {
      await billing("99-901-I02", "2026-02-27", "DAY-OTHER", {
        type: "ACCPAY",
      })

      await expectTwin()
    })

    it("falls through a newer invoice with only free-text lines", async () => {
      await billing("99-901-I02", "2026-02-27", null)

      await expectTwin()
    })

    it("ranks an undated invoice after a dated one", async () => {
      await billing("99-901-I02", null, "DAY-OTHER")

      await expectTwin()
    })

    it("takes the later dated invoice", async () => {
      await billing("99-901-I02", "2026-02-27", "DAY-OTHER")

      expect(await fresh()).toMatchObject({
        itemCode: "DAY-OTHER",
        itemSource: "last_invoice",
      })
    })

    it("breaks a date tie by the most recently updated", async () => {
      await db
        .update(xeroInvoice)
        .set({ updatedAt: new Date("2026-02-02T10:00:00Z") })
      await billing("99-901-I02", "2026-02-01", "DAY-OTHER", {
        updatedAt: new Date("2026-02-02T09:00:00Z"),
      })

      await expectTwin()
    })
  })
})

describe("createInvoice", () => {
  beforeEach(async () => {
    await addEntry({ start: "2026-03-02T09:00:00Z", seconds: 7.5 * HOUR })
    await addEntry({ start: "2026-03-03T09:00:00Z", seconds: 3 * HOUR })
  })

  it("posts the item it chose from the rate when the project has none", async () => {
    await db.update(project).set({ xeroItemCode: null })

    const result = await createNow()

    expect(result).toMatchObject({ ok: true })
    const [post] = posts()
    expect(
      (post.body as { LineItems: { ItemCode: string }[] }).LineItems[0]
    ).toMatchObject({ ItemCode: "DAY" })
  })

  it("posts one draft and records it with its entries", async () => {
    await db.update(project).set({ invoiceTagTemplate: "" })
    const [{ id: userId }] = await db
      .insert(user)
      .values({ id: "u1", name: "Dir Example", email: "dir@example.com" })
      .returning({ id: user.id })
    const preview = await fresh()

    const result = await createInvoice(projectId, UNTIL, preview.fingerprint, {
      source: "manual",
      userId,
    })

    expect(result).toMatchObject({ ok: true, invoiceNumber: "99-901-I01" })
    expect(posts()).toHaveLength(1)
    const [post] = posts()
    const [run] = await runs()
    expect(post.body).not.toHaveProperty("Status")
    expect(post.body).toMatchObject({
      Type: "ACCREC",
      Reference: run.id,
      InvoiceNumber: "99-901-I01",
      LineAmountTypes: "Exclusive",
      Contact: { ContactID: CONTACT },
      Date: londonDate(new Date()),
      DueDate: preview.dueDate,
    })
    expect(post.headers.get("Idempotency-Key")).toBe(run.id)
    expect((post.body as { LineItems: unknown[] }).LineItems).toEqual([
      {
        ItemCode: "DAY",
        Description: "Example Build",
        Quantity: 1.5,
        UnitAmount: "400.00",
        LineAmount: "600.00",
        TaxType: "OUTPUT2",
      },
    ])
    expect(run).toMatchObject({
      status: "created",
      source: "manual",
      createdBy: userId,
      xeroInvoiceNumber: "99-901-I01",
      totalGbp: "600.00",
      cutoffAt: UNTIL,
    })
    expect(run.xeroInvoiceId).toBe(xeroInvoices[0].InvoiceID)
    expect((await runRows()).map((r) => r.timeEntryId).sort()).toEqual(
      preview.entries.map((e) => e.id).sort()
    )
  })

  it("posts the days rounded the way the director chose, on the fingerprint every way shares", async () => {
    // 11.5 hours is 1.5333 days: 1.5 to the nearest quarter, 1.75 up.
    await addEntry({ start: "2026-03-04T09:00:00Z" })
    const preview = await fresh()
    for (const direction of ["up", "down"] as const)
      expect(
        (await previewInvoice(projectId, UNTIL, direction)).fingerprint
      ).toBe(preview.fingerprint)

    const result = await createInvoice(
      projectId,
      UNTIL,
      preview.fingerprint,
      { source: "scheduled" },
      "up"
    )

    expect(result).toMatchObject({ ok: true })
    const [post] = posts()
    expect((post.body as { LineItems: unknown[] }).LineItems[0]).toMatchObject({
      Quantity: 1.75,
      LineAmount: "700.00",
    })
  })

  it("tags the entries and marks the run tagged", async () => {
    const result = await createNow()

    expect(result).toMatchObject({ ok: true, status: "tagged" })
    const [run] = await runs()
    expect(run.status).toBe("tagged")
    expect((await runRows()).every((r) => r.tagStatus === "tagged")).toBe(true)
    expect([...entryTags.values()]).toEqual([
      ["tag-99-901-I01"],
      ["tag-99-901-I01"],
    ])
  })

  it("makes one invoice when two creates of the same preview run at once", async () => {
    const preview = await fresh()
    const create = () =>
      createInvoice(projectId, UNTIL, preview.fingerprint, {
        source: "scheduled",
      })

    const results = await Promise.all([create(), create()])

    expect(posts()).toHaveLength(1)
    expect(await runs()).toHaveLength(1)
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(results.find((r) => !r.ok)).toMatchObject({
      ok: false,
      reason: "busy",
    })
  })

  describe("refuses, posting nothing,", () => {
    const refused = async (result: Awaited<ReturnType<typeof createNow>>) => {
      expect(posts()).toHaveLength(0)
      expect(await runs()).toHaveLength(0)
      return result
    }

    it("when the preview changed", async () => {
      const preview = await fresh()
      await addEntry({ start: "2026-03-04T09:00:00Z" })

      const result = await createInvoice(
        projectId,
        UNTIL,
        preview.fingerprint,
        { source: "scheduled" }
      )

      expect(await refused(result)).toMatchObject({ reason: "changed" })
    })

    it("when the lines were split another way since the preview", async () => {
      const preview = await fresh()
      await db
        .update(project)
        .set({ invoiceLineSplit: "member" })
        .where(eq(project.id, projectId))

      const result = await createInvoice(
        projectId,
        UNTIL,
        preview.fingerprint,
        { source: "scheduled" }
      )

      expect(await refused(result)).toMatchObject({ reason: "changed" })
    })

    it("when the next number changed", async () => {
      xeroInvoices.push({
        InvoiceID: randomUUID(),
        InvoiceNumber: "99-901-I05",
        Reference: "by hand",
        Status: "AUTHORISED",
      })

      expect(await refused(await createNow())).toMatchObject({
        reason: "number_changed",
      })
    })

    it("when another invoice holds the number", async () => {
      xeroInvoices.push({
        InvoiceID: randomUUID(),
        InvoiceNumber: "99-901-i01",
        Reference: "by hand",
        Status: "DRAFT",
      })

      expect(await refused(await createNow())).toMatchObject({
        reason: "number_taken",
      })
    })

    it("when the project is blocked", async () => {
      await db.update(project).set({ active: false })
      const preview = await fresh()

      const result = await createInvoice(
        projectId,
        UNTIL,
        preview.fingerprint,
        { source: "scheduled" }
      )

      expect(await refused(result)).toMatchObject({ reason: "blocked" })
    })
  })

  it("skips the number of a deleted draft the ledger still holds", async () => {
    await createNow()
    const [run] = await runs()
    xeroInvoices[0].Status = "DELETED"
    await db.insert(xeroInvoice).values({
      invoiceId: run.xeroInvoiceId!,
      type: "ACCREC",
      invoiceNumber: "99-901-I01",
      date: "2026-07-01",
      status: "DELETED",
      raw: {},
    })
    await addEntry({ start: "2026-07-02T09:00:00Z" })
    const later = new Date("2026-07-31T22:00:00Z")
    const preview = await previewInvoice(projectId, later)

    const result = await createInvoice(projectId, later, preview.fingerprint, {
      source: "scheduled",
    })

    expect(preview.invoiceNumber).toBe("99-901-I02")
    expect(result).toMatchObject({ ok: true, invoiceNumber: "99-901-I02" })
    expect(posts()).toHaveLength(2)
  })

  it("frees the entries of an invoice Xero rejected", async () => {
    const before = await fresh()
    postBehaviour = "reject"

    const result = await createNow()

    const reason =
      "Xero POST Invoices failed: 400 The contact could not be found."
    expect(result).toMatchObject({
      ok: false,
      reason: "rejected",
      message: reason,
    })
    expect(await runs()).toEqual([
      expect.objectContaining({
        status: "failed",
        xeroInvoiceNumber: null,
        error: reason,
      }),
    ])
    expect(await runRows()).toEqual([])
    const after = await fresh()
    expect(after.entries).toEqual(before.entries)
    expect(after.invoiceNumber).toBe("99-901-I01")
    expect(after.fingerprint).toBe(before.fingerprint)
  })

  it("leaves an interrupted invoice pending, and settles it as created when Xero has it", async () => {
    postBehaviour = "network-after-create"
    expect(await createNow()).toMatchObject({
      ok: false,
      reason: "interrupted",
    })
    const [pending] = await runs()
    expect(pending.status).toBe("pending")
    expect(await runRows()).toHaveLength(2)

    postBehaviour = "ok"
    await createNow()

    const [settled] = await runs()
    expect(settled).toMatchObject({
      status: "tagged",
      xeroInvoiceId: xeroInvoices[0].InvoiceID,
    })
    expect((await runRows()).map((r) => r.tagStatus)).toEqual([
      "tagged",
      "tagged",
    ])
    expect(await runs()).toHaveLength(1)
    expect(posts()).toHaveLength(1)
  })

  it("settles an interrupted invoice as failed when Xero does not have it, and bills again", async () => {
    const first = await fresh()
    postBehaviour = "network"
    await createNow()
    const [pending] = await runs()
    expect(pending.status).toBe("pending")

    postBehaviour = "ok"
    const result = await createInvoice(projectId, UNTIL, first.fingerprint, {
      source: "scheduled",
    })

    expect(result).toMatchObject({ ok: true, invoiceNumber: "99-901-I01" })
    const all = await runs()
    expect(all.find((r) => r.id === pending.id)).toMatchObject({
      status: "failed",
      xeroInvoiceNumber: null,
    })
    expect(all.filter((r) => r.status !== "failed")).toHaveLength(1)
    expect(await runRows()).toHaveLength(2)
  })

  it("keeps the invoice when tagging fails, and retagRun finishes without touching tagged entries", async () => {
    const [first, second] = [...entryTags.keys()].sort()
    entryTags.set(first, ["existing-tag"])
    patchFailures = 1

    const result = await createNow()

    expect(result).toMatchObject({ ok: true, status: "created" })
    const [run] = await runs()
    expect(run.status).toBe("created")
    const rows = await runRows()
    expect(rows.find((r) => r.timeEntryId === first)?.tagStatus).toBe("failed")
    expect(rows.find((r) => r.timeEntryId === second)?.tagStatus).toBe("tagged")
    const patchesBefore = patches().length

    const retagged = await retagRun(run.id)

    expect(retagged).toMatchObject({ tagged: 1, failed: 0, runTagged: true })
    expect((await runs())[0].status).toBe("tagged")
    expect(
      patches()
        .slice(patchesBefore)
        .map((p) => p.body)
    ).toEqual([
      {
        ids: [first],
        changes: { tags: ["existing-tag", "tag-99-901-I01"] },
      },
    ])
    expect(entryTags.get(first)).toEqual(["existing-tag", "tag-99-901-I01"])
  })

  it("marks a created run tagged when retagRun finds every entry already tagged", async () => {
    await createNow()
    const [run] = await runs()
    await db
      .update(invoiceRun)
      .set({ status: "created" })
      .where(eq(invoiceRun.id, run.id))
    const patchesBefore = patches().length

    const retagged = await retagRun(run.id)

    expect(retagged).toMatchObject({ tagged: 0, failed: 0, runTagged: true })
    expect((await runs())[0].status).toBe("tagged")
    expect(patches()).toHaveLength(patchesBefore)
  })

  it("refuses to retag while another invoice holds the lease", async () => {
    patchFailures = 1
    await createNow()
    const [run] = await runs()
    await db
      .update(syncLock)
      .set({ token: randomUUID(), lockedUntil: new Date(Date.now() + 60_000) })
      .where(eq(syncLock.id, "invoice"))
    const patchesBefore = patches().length

    await expect(retagRun(run.id)).rejects.toThrow(/being created or tagged/)
    expect(patches()).toHaveLength(patchesBefore)
    expect((await runs())[0].status).toBe("created")
  })

  it("records the tag it applied on the run", async () => {
    await createNow()

    expect((await runs())[0]).toMatchObject({
      tagName: "99-901-I01",
      tagId: "tag-99-901-I01",
    })
  })

  it("retags with the run's own tag after the template changed", async () => {
    patchFailures = 1
    await createNow()
    const [run] = await runs()
    expect(run.status).toBe("created")
    await db.update(project).set({ invoiceTagTemplate: "edited-{number}" })

    const retagged = await retagRun(run.id)

    expect(retagged).toMatchObject({ failed: 0, runTagged: true })
    expect([...entryTags.values()]).toEqual([
      ["tag-99-901-I01"],
      ["tag-99-901-I01"],
    ])
    expect(solidtimeTags.map((t) => t.name)).toEqual(["99-901-I01"])
  })

  it("turns tagging off for an empty template", async () => {
    await db.update(project).set({ invoiceTagTemplate: "" })

    const result = await createNow()

    expect(result).toMatchObject({ ok: true, status: "created" })
    expect(patches()).toHaveLength(0)
  })
})

describe("a running timer", () => {
  const LATER = new Date("2026-07-31T23:00:00Z")
  const LATEST = new Date("2026-08-31T23:00:00Z")
  let running: string

  beforeEach(async () => {
    await addEntry({ start: "2026-03-02T09:00:00Z", seconds: 4 * HOUR })
    running = await addEntry({
      start: "2026-03-03T09:00:00Z",
      running: true,
      userId: BOB,
    })
  })

  const createAt = async (until: Date) => {
    const preview = await previewInvoice(projectId, until)
    return createInvoice(projectId, until, preview.fingerprint, {
      source: "scheduled",
    })
  }
  const stop = () =>
    db
      .update(solidtimeTimeEntry)
      .set({
        end: new Date("2026-03-03T11:00:00Z"),
        durationSeconds: 2 * HOUR,
      })
      .where(eq(solidtimeTimeEntry.id, running))
  const billings = async () =>
    (await runRows()).filter((r) => r.timeEntryId === running)

  it("does not block, and warns who and since when", async () => {
    const preview = await fresh()

    expect(kinds(preview)).toEqual([])
    expect(preview.entries.map((e) => e.id)).not.toContain(running)
    expect(preview.carriedOver).toBe(0)
    expect(preview.warnings).toContainEqual({
      kind: "timer_running",
      timers: [
        {
          entryId: running,
          userId: BOB,
          name: "Bob Example",
          since: "2026-03-03T09:00:00.000Z",
        },
      ],
      message: expect.stringMatching(/Bob Example.*3 Mar 2026, 09:00/),
    })
  })

  it("creates the invoice without it and records it as running", async () => {
    const result = await createNow()

    expect(result).toMatchObject({ ok: true, invoiceNumber: "99-901-I01" })
    expect(await billings()).toEqual([])
    const [run] = await runs()
    expect(await db.select().from(invoiceRunDeferredEntry)).toEqual([
      {
        runId: run.id,
        timeEntryId: running,
        userId: BOB,
        startedAt: new Date("2026-03-03T09:00:00Z"),
      },
    ])
  })

  it("bills it on the next invoice once stopped, and never twice", async () => {
    await createNow()
    await stop()

    const next = await previewInvoice(projectId, LATER)

    expect(next.problems).toEqual([])
    expect(next.entries).toEqual([{ id: running, seconds: 2 * HOUR }])
    expect(next.carriedOver).toBe(1)
    expect(next.warnings).toEqual([])
    expect(await createAt(LATER)).toMatchObject({
      ok: true,
      invoiceNumber: "99-901-I02",
    })
    expect(await billings()).toHaveLength(1)

    const after = await previewInvoice(projectId, LATEST)
    expect(after.entries).toEqual([])
    expect(after.warnings).toEqual([])
  })

  it("tags it on the next invoice, though it started before that window", async () => {
    await createNow()
    await stop()

    expect(await createAt(LATER)).toMatchObject({ ok: true, status: "tagged" })
    expect(await billings()).toMatchObject([{ tagStatus: "tagged" }])
    expect(entryTags.get(running)).toHaveLength(1)
  })

  it("warns and leaves it out again while it is still running", async () => {
    await createNow()
    await addEntry({ start: "2026-07-02T09:00:00Z" })

    const next = await previewInvoice(projectId, LATER)
    expect(next.warnings.map((w) => w.kind)).toEqual(["timer_running"])
    await createAt(LATER)
    await stop()

    const after = await previewInvoice(projectId, LATEST)
    expect(after.entries.map((e) => e.id)).toEqual([running])
  })

  it("drops it quietly once it is deleted in Solidtime", async () => {
    await createNow()
    await db
      .delete(solidtimeTimeEntry)
      .where(eq(solidtimeTimeEntry.id, running))

    const next = await previewInvoice(projectId, LATER)

    expect(next.entries).toEqual([])
    expect(next.warnings).toEqual([])
    expect(kinds(next)).toEqual(["no_entries"])
  })
})
