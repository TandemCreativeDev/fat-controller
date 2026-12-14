import { randomUUID } from "node:crypto"

import { eq, sql } from "drizzle-orm"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

import { db, pool } from "@/db"
import {
  invoiceRun,
  invoiceRunDeferredEntry,
  invoiceRunEntry,
  invoiceRunReleasedEntry,
  project,
  projectSolidtime,
  settings,
  solidtimeMember,
  solidtimeProject,
  solidtimeTimeEntry,
  syncCursor,
  syncRun,
  xeroConnection,
  xeroInvoice,
  xeroInvoiceLine,
  xeroItem,
} from "@/db/schema"
import { env } from "@/env"
import { encrypt, parseKey } from "@/lib/crypto"
import { resetThrottle } from "@/lib/xero/client"

vi.hoisted(() => {
  process.env.SOLIDTIME_API_URL = "https://solidtime.example.com"
  process.env.SOLIDTIME_API_TOKEN = "test-token"
  process.env.SOLIDTIME_ORGANIZATION_ID = "org-1"
})

const { previewInvoice } = await import("@/lib/invoice-store")
const { releaseDeletedInvoices } = await import("@/lib/invoice-release")
const { retagRun, untagReleasedRun } = await import("@/lib/solidtime/tags")

const id = (kind: number, n: number) =>
  `dddddddd-${String(kind).padStart(4, "0")}-4000-8000-${String(n).padStart(12, "0")}`
const ST_PROJECT = id(4, 1)
const ST_OTHER = id(4, 2)
const ALICE = id(5, 1)
const HOUR = 3600
const UNTIL = new Date("2026-06-30T23:00:00Z")
const TAG = { id: "tag-1", name: "99-901-I01" }

let projectId: string
let otherProjectId: string
let patchFailures = 0
let patched: { ids: string[]; tags: string[] }[] = []
let entryTags = new Map<string, string[]>()
let entryStarts = new Map<string, Date>()
let solidtimeTags = [TAG]

const stubFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input))
  const method = init?.method ?? "GET"
  if (url.pathname.endsWith("/tags"))
    return Response.json({ data: solidtimeTags, meta: { last_page: 1 } })
  if (url.pathname.endsWith("/time-entries")) {
    if (method === "PATCH") {
      if (patchFailures > 0) {
        patchFailures--
        return new Response("boom", { status: 500 })
      }
      const body = JSON.parse(String(init?.body))
      patched.push({ ids: body.ids, tags: body.changes.tags })
      for (const entryId of body.ids) entryTags.set(entryId, body.changes.tags)
      return Response.json({ success: body.ids, error: [] })
    }
    // Solidtime lists by an entry's start.
    const from = new Date(url.searchParams.get("start")!)
    const to = new Date(url.searchParams.get("end")!)
    const listed = [...entryTags].filter(([entryId]) => {
      const start = entryStarts.get(entryId)
      return !start || (start >= from && start <= to)
    })
    return Response.json({
      data: listed.map(([entryId, tags]) => ({ id: entryId, tags })),
      meta: { total: listed.length },
    })
  }
  return new Response("unexpected", { status: 500 })
})

let entryCount = 0
async function addEntry(o: {
  start: string
  projectId?: string
  running?: boolean
}) {
  const entryId = id(1, ++entryCount)
  const start = new Date(o.start)
  await db.insert(solidtimeTimeEntry).values({
    id: entryId,
    userId: ALICE,
    projectId: o.projectId ?? ST_PROJECT,
    start,
    end: o.running ? null : new Date(start.getTime() + HOUR * 1000),
    durationSeconds: o.running ? 0 : HOUR,
    billable: true,
    type: "work",
    raw: {},
  })
  entryTags.set(entryId, [])
  entryStarts.set(entryId, start)
  return entryId
}

/** An app-created run in the ledger, its invoice in Xero in the given status, its entries tagged. */
async function addRun(o: {
  number: string
  cutoffAt: string
  entryIds: string[]
  xeroStatus?: string
  source?: "manual" | "scheduled" | "reconciled"
  status?: "created" | "tagged"
  forProject?: string
  /** Leave the entries for retagRun to tag. */
  untagged?: boolean
  windowFrom?: string
  tag?: { id: string; name: string }
}) {
  const runId = randomUUID()
  const invoiceId = randomUUID()
  await db.insert(xeroInvoice).values({
    invoiceId,
    type: "ACCREC",
    invoiceNumber: o.number,
    date: "2026-03-10",
    status: o.xeroStatus ?? "DRAFT",
    raw: {},
  })
  await db.insert(invoiceRun).values({
    id: runId,
    projectId: o.forProject ?? projectId,
    windowFrom: new Date(o.windowFrom ?? "2026-01-01T00:00:00Z"),
    windowTo: new Date(o.cutoffAt),
    cutoffAt: new Date(o.cutoffAt),
    status: o.status ?? "tagged",
    source: o.source ?? "manual",
    xeroInvoiceId: invoiceId,
    xeroInvoiceNumber: o.number,
    totalGbp: "100.00",
    tagName: o.tag?.name,
    tagId: o.tag?.id,
  })
  if (o.entryIds.length)
    await db.insert(invoiceRunEntry).values(
      o.entryIds.map((timeEntryId) => ({
        runId,
        timeEntryId,
        durationSeconds: HOUR,
        tagStatus: o.untagged ? ("untagged" as const) : ("tagged" as const),
      }))
    )
  for (const entryId of o.entryIds)
    entryTags.set(
      entryId,
      o.untagged ? ["keep"] : [(o.tag ?? TAG).id, "keep"]
    )
  return { runId, invoiceId }
}

const setXeroStatus = (invoiceId: string, status: string) =>
  db
    .update(xeroInvoice)
    .set({ status })
    .where(eq(xeroInvoice.invoiceId, invoiceId))
const runOf = async (runId: string) =>
  (await db.select().from(invoiceRun).where(eq(invoiceRun.id, runId)))[0]
const billedBy = (runId: string) =>
  db.select().from(invoiceRunEntry).where(eq(invoiceRunEntry.runId, runId))
const released = (runId: string) =>
  db
    .select()
    .from(invoiceRunReleasedEntry)
    .where(eq(invoiceRunReleasedEntry.runId, runId))

beforeEach(async () => {
  await db.execute(
    sql`truncate invoice_run, invoice_run_entry, invoice_run_deferred_entry, invoice_run_released_entry, project, project_solidtime, solidtime_time_entry, solidtime_member, solidtime_project, xero_connection, xero_item, xero_invoice, sync_cursor, sync_run, sync_lock, settings, xero_invoice_line, "user" restart identity cascade`
  )
  entryCount = 0
  patchFailures = 0
  patched = []
  entryTags = new Map()
  entryStarts = new Map()
  solidtimeTags = [TAG]
  stubFetch.mockClear()
  resetThrottle()
  vi.stubGlobal("fetch", stubFetch)
  const key = parseKey(env.TOKEN_ENCRYPTION_KEY!)
  await db.insert(xeroConnection).values({
    tenantId: id(2, 1),
    tenantName: "Demo Co",
    refreshTokenEnc: encrypt("refresh", key),
    accessTokenEnc: encrypt("access", key),
    accessTokenExpiresAt: new Date(Date.now() + 30 * 60_000),
    scopes: "openid accounting.invoices accounting.contacts.read",
  })
  await db
    .insert(settings)
    .values({ key: "forecast_start_date", value: "2026-01-01" })
  const projects = await db
    .insert(project)
    .values([
      {
        code: "99-901",
        name: "Example Build",
        xeroContactId: id(3, 1),
        chargeRateGbp: "400.00",
        xeroItemCode: "DAY",
      },
      {
        code: "99-902",
        name: "Example Other",
        xeroContactId: id(3, 1),
        chargeRateGbp: "400.00",
        xeroItemCode: "DAY",
      },
    ])
    .returning({ id: project.id, code: project.code })
  projectId = projects.find((p) => p.code === "99-901")!.id
  otherProjectId = projects.find((p) => p.code === "99-902")!.id
  await db.insert(solidtimeProject).values([
    { id: ST_PROJECT, name: "Build", raw: {} },
    { id: ST_OTHER, name: "Other", raw: {} },
  ])
  await db.insert(projectSolidtime).values([
    { solidtimeProjectId: ST_PROJECT, projectId },
    { solidtimeProjectId: ST_OTHER, projectId: otherProjectId },
  ])
  await db
    .insert(solidtimeMember)
    .values({ id: id(7, 1), userId: ALICE, name: "Alice Example", raw: {} })
  await db.insert(xeroItem).values({
    itemId: id(6, 1),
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

describe.each([
  ["a deleted draft", "DELETED"],
  ["a voided invoice", "VOIDED"],
])("releaseDeletedInvoices: %s", (_name, status) => {
  it("frees the entries, keeps the run as released, and takes only its tag off", async () => {
    const a = await addEntry({ start: "2026-03-02T09:00:00Z" })
    const b = await addEntry({ start: "2026-03-03T09:00:00Z" })
    const { runId, invoiceId } = await addRun({
      number: "99-901-I01",
      cutoffAt: "2026-03-10T12:00:00Z",
      entryIds: [a, b],
    })
    await setXeroStatus(invoiceId, status)

    expect(await releaseDeletedInvoices()).toEqual({
      status: "done",
      released: 1,
      untagFailed: 0,
      deferralsDropped: 0,
    })

    expect(await runOf(runId)).toMatchObject({
      status: "released",
      xeroInvoiceNumber: "99-901-I01",
      xeroInvoiceId: invoiceId,
      cutoffAt: new Date("2026-03-10T12:00:00Z"),
    })
    expect(await billedBy(runId)).toEqual([])
    expect((await released(runId)).map((r) => [r.untag, r.untagError])).toEqual(
      [
        [false, null],
        [false, null],
      ]
    )
    expect(entryTags.get(a)).toEqual(["keep"])
    expect(entryTags.get(b)).toEqual(["keep"])
    expect(patched).toHaveLength(1)
  })

  it("lets the next preview bill the entries, even behind a later run's cutoff", async () => {
    const a = await addEntry({ start: "2026-03-02T09:00:00Z" })
    const later = await addEntry({ start: "2026-03-12T09:00:00Z" })
    const first = await addRun({
      number: "99-901-I01",
      cutoffAt: "2026-03-10T12:00:00Z",
      entryIds: [a],
    })
    await addRun({
      number: "99-901-I02",
      cutoffAt: "2026-03-20T12:00:00Z",
      entryIds: [later],
    })
    expect((await previewInvoice(projectId, UNTIL)).entries).toEqual([])

    await setXeroStatus(first.invoiceId, status)
    await releaseDeletedInvoices()

    const preview = await previewInvoice(projectId, UNTIL)
    expect(preview.entries.map((e) => e.id)).toEqual([a])
    expect(preview.window.from).toBe("2026-03-20T12:00:00.000Z")
    // Freed and inside a live run's window: billed once, carried over once.
    expect(preview.carriedOver).toBe(1)
    expect(preview.invoiceNumber).toBe("99-901-I03")
  })

  it("still bills time logged late in a released run's window", async () => {
    const a = await addEntry({ start: "2026-03-02T09:00:00Z" })
    const later = await addEntry({ start: "2026-03-12T09:00:00Z" })
    const first = await addRun({
      number: "99-901-I01",
      windowFrom: "2026-03-01T18:00:00Z",
      cutoffAt: "2026-03-10T12:00:00Z",
      entryIds: [a],
    })
    await addRun({
      number: "99-901-I02",
      windowFrom: "2026-03-10T12:00:00Z",
      cutoffAt: "2026-03-20T12:00:00Z",
      entryIds: [later],
    })
    await setXeroStatus(first.invoiceId, status)
    await releaseDeletedInvoices()
    const late = await addEntry({ start: "2026-03-05T09:00:00Z" })

    const preview = await previewInvoice(projectId, UNTIL)

    expect(preview.entries.map((e) => e.id).sort()).toEqual([a, late].sort())
    expect(preview.carriedOver).toBe(2)
  })

  it("leaves a live invoice, a reconciled run and an untouched draft alone", async () => {
    const a = await addEntry({ start: "2026-03-02T09:00:00Z" })
    const b = await addEntry({ start: "2026-03-03T09:00:00Z" })
    const live = await addRun({
      number: "99-901-I01",
      cutoffAt: "2026-03-10T12:00:00Z",
      entryIds: [a],
      xeroStatus: "AUTHORISED",
    })
    const reconciled = await addRun({
      number: "99-901-I02",
      cutoffAt: "2026-03-11T12:00:00Z",
      entryIds: [b],
      source: "reconciled",
      xeroStatus: status,
    })

    expect(await releaseDeletedInvoices()).toMatchObject({ released: 0 })

    expect((await runOf(live.runId)).status).toBe("tagged")
    expect((await runOf(reconciled.runId)).status).toBe("tagged")
    expect(await billedBy(live.runId)).toHaveLength(1)
    expect(await billedBy(reconciled.runId)).toHaveLength(1)
    expect(stubFetch).not.toHaveBeenCalled()
  })
})

describe("releaseDeletedInvoices: tags", () => {
  it("still releases the run when Solidtime refuses, records the failure, and a retry finishes it", async () => {
    const a = await addEntry({ start: "2026-03-02T09:00:00Z" })
    const { runId, invoiceId } = await addRun({
      number: "99-901-I01",
      cutoffAt: "2026-03-10T12:00:00Z",
      entryIds: [a],
    })
    await setXeroStatus(invoiceId, "DELETED")
    patchFailures = 1

    expect(await releaseDeletedInvoices()).toMatchObject({
      released: 1,
      untagFailed: 1,
    })

    expect((await runOf(runId)).status).toBe("released")
    expect(await billedBy(runId)).toEqual([])
    const [row] = await released(runId)
    expect(row.untag).toBe(true)
    expect(row.untagError).toContain("500")
    expect(entryTags.get(a)).toEqual([TAG.id, "keep"])

    expect(await untagReleasedRun(runId)).toEqual({ removed: 1, failed: 0, tagGone: false })

    expect(entryTags.get(a)).toEqual(["keep"])
    expect((await released(runId))[0]).toMatchObject({
      untag: false,
      untagError: null,
    })
    expect(await untagReleasedRun(runId)).toEqual({ removed: 0, failed: 0, tagGone: false })
  })

  async function taggedThenDeleted() {
    const a = await addEntry({ start: "2026-03-02T09:00:00Z" })
    const { runId, invoiceId } = await addRun({
      number: "99-901-I01",
      cutoffAt: "2026-03-10T12:00:00Z",
      entryIds: [a],
      status: "created",
      untagged: true,
    })
    expect(await retagRun(runId)).toMatchObject({ tagged: 1, failed: 0 })
    expect(entryTags.get(a)).toEqual(["keep", TAG.id])
    await setXeroStatus(invoiceId, "DELETED")
    return { a, runId }
  }

  it("removes the run's own tag after the project's template was edited", async () => {
    const { a, runId } = await taggedThenDeleted()
    await db
      .update(project)
      .set({ invoiceTagTemplate: "edited-{number}" })
      .where(eq(project.id, projectId))

    expect(await releaseDeletedInvoices()).toMatchObject({
      released: 1,
      untagFailed: 0,
    })

    expect(entryTags.get(a)).toEqual(["keep"])
    expect((await released(runId))[0]).toMatchObject({
      untag: false,
      untagError: null,
    })
  })

  it("counts the entries untagged, with no retry, when the tag was deleted in Solidtime", async () => {
    const { runId } = await taggedThenDeleted()
    solidtimeTags = []
    const patchesBefore = patched.length

    expect(await releaseDeletedInvoices()).toMatchObject({
      released: 1,
      untagFailed: 0,
    })

    expect(patched).toHaveLength(patchesBefore)
    expect((await released(runId))[0]).toMatchObject({
      untag: false,
      untagError:
        "The tag no longer exists in Solidtime, so there was nothing to remove.",
    })
    expect(await untagReleasedRun(runId)).toMatchObject({
      removed: 0,
      failed: 0,
    })
  })

  it("takes the tag off an entry that started before the run's window", async () => {
    const early = await addEntry({ start: "2026-02-20T09:00:00Z" })
    const { runId, invoiceId } = await addRun({
      number: "99-901-I01",
      cutoffAt: "2026-03-10T12:00:00Z",
      windowFrom: "2026-03-01T00:00:00Z",
      entryIds: [early],
    })
    await setXeroStatus(invoiceId, "DELETED")

    expect(await releaseDeletedInvoices()).toMatchObject({
      released: 1,
      untagFailed: 0,
    })

    expect(patched).toEqual([{ ids: [early], tags: ["keep"] }])
    expect(entryTags.get(early)).toEqual(["keep"])
    expect((await released(runId))[0]).toMatchObject({
      untag: false,
      untagError: null,
    })
  })

  it("leaves a shared tag on an entry a live run billed again under it", async () => {
    const shared = { id: "tag-static", name: "invoiced" }
    solidtimeTags = [shared]
    await db
      .update(project)
      .set({ invoiceTagTemplate: "invoiced" })
      .where(eq(project.id, projectId))
    const a = await addEntry({ start: "2026-03-02T09:00:00Z" })
    const first = await addRun({
      number: "99-901-I01",
      cutoffAt: "2026-03-10T12:00:00Z",
      entryIds: [a],
      tag: shared,
    })
    await setXeroStatus(first.invoiceId, "DELETED")
    patchFailures = 1
    await releaseDeletedInvoices()
    expect((await released(first.runId))[0].untag).toBe(true)
    await addRun({
      number: "99-901-I02",
      cutoffAt: "2026-03-20T12:00:00Z",
      entryIds: [a],
      xeroStatus: "AUTHORISED",
      tag: shared,
    })

    expect(await untagReleasedRun(first.runId)).toEqual({
      removed: 1,
      failed: 0,
      tagGone: false,
    })

    expect(patched).toEqual([])
    expect(entryTags.get(a)).toEqual([shared.id, "keep"])
    expect((await released(first.runId))[0]).toMatchObject({
      untag: false,
      untagError: null,
    })
  })

  it("refuses to untag a run that is not released", async () => {
    const { runId } = await addRun({
      number: "99-901-I01",
      cutoffAt: "2026-03-10T12:00:00Z",
      entryIds: [],
    })
    await expect(untagReleasedRun(runId)).rejects.toThrow("not released")
  })

  it("never reuses a released run's number", async () => {
    const { invoiceId } = await addRun({
      number: "99-901-I01",
      cutoffAt: "2026-03-10T12:00:00Z",
      entryIds: [],
    })
    await setXeroStatus(invoiceId, "DELETED")
    await releaseDeletedInvoices()

    expect((await previewInvoice(projectId, UNTIL)).invoiceNumber).toBe(
      "99-901-I02"
    )
  })
})

describe("releaseDeletedInvoices: the lease", () => {
  it("is busy while another create or reconcile holds it, and releases nothing", async () => {
    const a = await addEntry({ start: "2026-03-02T09:00:00Z" })
    const { runId, invoiceId } = await addRun({
      number: "99-901-I01",
      cutoffAt: "2026-03-10T12:00:00Z",
      entryIds: [a],
    })
    await setXeroStatus(invoiceId, "VOIDED")
    await db.execute(
      sql`insert into sync_lock (id, token, locked_until) values ('invoice', gen_random_uuid(), now() + interval '1 minute')`
    )

    expect(await releaseDeletedInvoices()).toEqual({ status: "busy" })

    expect((await runOf(runId)).status).toBe("tagged")
    expect(await billedBy(runId)).toHaveLength(1)
  })

  it("refuses a manual untag while another holds it, and patches nothing", async () => {
    const a = await addEntry({ start: "2026-03-02T09:00:00Z" })
    const { runId, invoiceId } = await addRun({
      number: "99-901-I01",
      cutoffAt: "2026-03-10T12:00:00Z",
      entryIds: [a],
    })
    await setXeroStatus(invoiceId, "DELETED")
    patchFailures = 1
    await releaseDeletedInvoices()
    await db.execute(
      sql`insert into sync_lock (id, token, locked_until) values ('invoice', gen_random_uuid(), now() + interval '1 minute') on conflict (id) do update set locked_until = excluded.locked_until`
    )

    await expect(untagReleasedRun(runId)).rejects.toThrow(
      "Another invoice is being created or tagged."
    )

    expect(patched).toEqual([])
    expect((await released(runId))[0].untag).toBe(true)
    expect(entryTags.get(a)).toEqual([TAG.id, "keep"])
  })
})

describe("a freed entry and an invoice raised outside the app", () => {
  /** A hand-made invoice reusing the released number: the reconcile flags it. */
  async function raiseByHand(sentAt: string) {
    const invoiceId = randomUUID()
    await db.insert(xeroInvoice).values({
      invoiceId,
      type: "ACCREC",
      invoiceNumber: "99-901-I01",
      date: sentAt.slice(0, 10),
      status: "AUTHORISED",
      subTotal: "400.00",
      sentAt: new Date(sentAt),
      raw: {},
    })
    await db.insert(xeroInvoiceLine).values({
      lineItemId: randomUUID(),
      invoiceId,
      description: "Development",
      itemCode: "DAY",
      quantity: "1",
    })
  }

  it("is not offered again when it started by the flagged invoice's sent time", async () => {
    const a = await addEntry({ start: "2026-03-02T09:00:00Z" })
    const { invoiceId } = await addRun({
      number: "99-901-I01",
      cutoffAt: "2026-03-10T12:00:00Z",
      entryIds: [a],
    })
    await setXeroStatus(invoiceId, "DELETED")
    await releaseDeletedInvoices()
    await raiseByHand("2026-03-11T17:00:00Z")

    const preview = await previewInvoice(projectId, UNTIL)

    expect(preview.entries).toEqual([])
    expect(preview.warnings.map((w) => w.kind)).toContain("flagged_invoices")
  })

  it("is still offered when it started after the flagged invoice's sent time", async () => {
    const a = await addEntry({ start: "2026-03-02T09:00:00Z" })
    const b = await addEntry({ start: "2026-03-12T09:00:00Z" })
    const c = await addEntry({ start: "2026-03-18T09:00:00Z" })
    const first = await addRun({
      number: "99-901-I01",
      cutoffAt: "2026-03-10T12:00:00Z",
      entryIds: [a],
    })
    const second = await addRun({
      number: "99-901-I02",
      cutoffAt: "2026-03-15T12:00:00Z",
      entryIds: [b],
    })
    await addRun({
      number: "99-901-I03",
      cutoffAt: "2026-03-20T12:00:00Z",
      entryIds: [c],
      xeroStatus: "AUTHORISED",
    })
    await setXeroStatus(first.invoiceId, "DELETED")
    await setXeroStatus(second.invoiceId, "VOIDED")
    await releaseDeletedInvoices()
    await raiseByHand("2026-03-11T17:00:00Z")

    const preview = await previewInvoice(projectId, UNTIL)

    expect(preview.entries.map((e) => e.id)).toEqual([b])
    expect(preview.window.from).toBe("2026-03-20T12:00:00.000Z")
  })
})

describe("a deferred running timer", () => {
  async function deferTimer() {
    const timer = await addEntry({
      start: "2026-03-05T09:00:00Z",
      running: true,
    })
    const { runId } = await addRun({
      number: "99-901-I01",
      cutoffAt: "2026-03-10T12:00:00Z",
      entryIds: [],
      xeroStatus: "AUTHORISED",
    })
    await db.insert(invoiceRunDeferredEntry).values({
      runId,
      timeEntryId: timer,
      userId: ALICE,
      startedAt: new Date("2026-03-05T09:00:00Z"),
    })
    await db
      .update(solidtimeTimeEntry)
      .set({ end: new Date("2026-03-05T10:00:00Z"), durationSeconds: HOUR })
      .where(eq(solidtimeTimeEntry.id, timer))
    return { timer, runId }
  }

  it("is billed by the project it was deferred for while it stays there", async () => {
    const { timer } = await deferTimer()

    const preview = await previewInvoice(projectId, UNTIL)

    expect(preview.entries.map((e) => e.id)).toEqual([timer])
    expect((await previewInvoice(otherProjectId, UNTIL)).entries).toEqual([])
  })

  it("is billed by the project it moved to in Solidtime, and no longer by the old one", async () => {
    const { timer } = await deferTimer()
    await db
      .update(solidtimeTimeEntry)
      .set({ projectId: ST_OTHER })
      .where(eq(solidtimeTimeEntry.id, timer))

    expect((await previewInvoice(otherProjectId, UNTIL)).entries).toEqual([
      expect.objectContaining({ id: timer }),
    ])
    expect((await previewInvoice(projectId, UNTIL)).entries).toEqual([])
  })

  it("drops the old project's deferral once the entry's new project has billed it", async () => {
    const { timer, runId } = await deferTimer()
    const billed = await addRun({
      number: "99-902-I01",
      cutoffAt: "2026-03-15T12:00:00Z",
      entryIds: [timer],
      xeroStatus: "AUTHORISED",
      forProject: otherProjectId,
    })

    expect(await releaseDeletedInvoices()).toMatchObject({
      status: "done",
      deferralsDropped: 1,
    })

    expect(
      await db
        .select()
        .from(invoiceRunDeferredEntry)
        .where(eq(invoiceRunDeferredEntry.runId, runId))
    ).toEqual([])
    expect(await billedBy(billed.runId)).toHaveLength(1)
  })
})
