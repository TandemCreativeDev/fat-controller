import { randomUUID } from "node:crypto"

import { eq } from "drizzle-orm"
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { db, pool } from "@/db"
import {
  invoiceCronMiss,
  invoiceRun,
  invoiceRunEntry,
  project,
  solidtimeTimeEntry,
  syncCursor,
  syncLock,
  syncRun,
} from "@/db/schema"
import { env } from "@/env"
import { addDays, londonDate } from "@/lib/forecast"
import { previewInvoice } from "@/lib/invoice-store"
import { resetThrottle } from "@/lib/xero/client"
import {
  addProject,
  rejectInvoicesStartingWith,
  resetStubs,
  respond,
  seedBase,
  xeroPosts,
} from "./invoice-stub"

vi.hoisted(() => {
  process.env.SOLIDTIME_API_URL = "https://solidtime.example.com"
  process.env.SOLIDTIME_API_TOKEN = "test-token"
  process.env.SOLIDTIME_ORGANIZATION_ID = "org-1"
})

const { GET } = await import("@/app/api/cron/invoices/route")

const stubFetch = vi.fn(async (input: string | URL, init?: RequestInit) =>
  respond(input, init)
)

type Result = {
  date: string
  projects: {
    code: string
    outcome: "created" | "skipped" | "failed"
    reason?: string
    invoiceNumber?: string
    warnings?: string[]
  }[]
}

const call = (secret = env.CRON_SECRET) =>
  GET(
    new Request("http://localhost/api/cron/invoices", {
      headers: secret ? { authorization: `Bearer ${secret}` } : {},
    })
  )
async function run() {
  const res = await call()
  const body = (await res.json()) as Result
  return { status: res.status, body }
}
const outcome = (r: Result, code: string) =>
  r.projects.find((p) => p.code === code)

const clock = async (iso: string) => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date(iso))
  await seedBase(new Date(iso))
}

/** Now, as the cron sees it; its entries are from the day before. */
const NOW = () => new Date()
const yesterdayAt = (hour: number, today: string) =>
  new Date(`${addDays(today, -1)}T${String(hour).padStart(2, "0")}:00:00Z`)

beforeEach(() => {
  resetStubs()
  resetThrottle()
  stubFetch.mockClear()
  vi.stubGlobal("fetch", stubFetch)
})

afterEach(() => {
  vi.useRealTimers()
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
})

describe("GET /api/cron/invoices: access", () => {
  it("refuses a request without the secret, or with a wrong one", async () => {
    expect((await call("")).status).toBe(401)
    expect((await call("wrong")).status).toBe(401)
    expect(stubFetch).not.toHaveBeenCalled()
  })
})

describe("GET /api/cron/invoices: who is invoiced", () => {
  it("creates an invoice for the project due today only, and says why it skipped the others", async () => {
    await clock(new Date().toISOString())
    const today = londonDate(NOW())
    const entryStart = yesterdayAt(9, today)
    await addProject({ code: "99-101", name: "Due", anchor: today, entryStart })
    await addProject({
      code: "99-102",
      name: "Tomorrow",
      anchor: addDays(today, 1),
      entryStart,
    })
    await addProject({
      code: "99-103",
      name: "Inactive",
      anchor: today,
      active: false,
      entryStart,
    })

    const { status, body } = await run()

    expect(status).toBe(200)
    expect(xeroPosts()).toHaveLength(1)
    expect(outcome(body, "99-101")).toMatchObject({
      outcome: "created",
      invoiceNumber: "99-101-I01",
    })
    expect(outcome(body, "99-102")).toMatchObject({
      outcome: "skipped",
      reason: expect.stringContaining("not one of its invoice dates"),
    })
    expect(outcome(body, "99-103")).toMatchObject({
      outcome: "skipped",
      reason: expect.stringContaining("not active"),
    })
    const [created] = await db.select().from(invoiceRun)
    expect(created).toMatchObject({ source: "scheduled", createdBy: null })
    expect(await db.select().from(invoiceCronMiss)).toEqual([])
  })

  it("does nothing the second time it is called on the same day", async () => {
    await clock(new Date().toISOString())
    const today = londonDate(NOW())
    await addProject({
      code: "99-101",
      name: "Due",
      anchor: today,
      entryStart: yesterdayAt(9, today),
    })

    await run()
    const second = await run()

    expect(xeroPosts()).toHaveLength(1)
    expect(outcome(second.body, "99-101")).toMatchObject({
      outcome: "skipped",
      reason: expect.stringContaining("already made today"),
    })
    expect(await db.select().from(invoiceRun)).toHaveLength(1)
  })

  it("still invoices a project whose past invoice the morning sync matched today", async () => {
    await clock(new Date().toISOString())
    const today = londonDate(NOW())
    const entryStart = yesterdayAt(9, today)
    const { projectId } = await addProject({
      code: "99-111",
      name: "Matched",
      anchor: today,
      entryStart,
    })
    const before = new Date(entryStart.getTime() - 7 * 86_400_000)
    await db.insert(invoiceRun).values({
      projectId,
      windowFrom: new Date(before.getTime() - 86_400_000),
      windowTo: before,
      cutoffAt: before,
      status: "created",
      source: "reconciled",
      xeroInvoiceId: randomUUID(),
      xeroInvoiceNumber: "TST-0001",
      totalGbp: "0.00",
    })

    const { body } = await run()

    expect(outcome(body, "99-111")).toMatchObject({ outcome: "created" })
    expect(xeroPosts()).toHaveLength(1)
  })

  it("carries on past a blocked project and a rejected create, and answers 500", async () => {
    await clock(new Date().toISOString())
    const today = londonDate(NOW())
    const entryStart = yesterdayAt(9, today)
    await addProject({
      code: "99-201",
      name: "Blocked",
      anchor: today,
      contact: false,
      entryStart,
    })
    await addProject({
      code: "99-202",
      name: "Rejected",
      anchor: today,
      entryStart,
    })
    await addProject({
      code: "99-203",
      name: "Clean",
      anchor: today,
      entryStart,
    })
    rejectInvoicesStartingWith("99-202")

    const { status, body } = await run()

    expect(status).toBe(500)
    expect(outcome(body, "99-201")).toMatchObject({
      outcome: "skipped",
      reason: expect.stringContaining("no Xero contact"),
    })
    expect(outcome(body, "99-202")).toMatchObject({ outcome: "failed" })
    expect(outcome(body, "99-203")).toMatchObject({
      outcome: "created",
      invoiceNumber: "99-203-I01",
    })
    const misses = await db
      .select({
        projectId: invoiceCronMiss.projectId,
        invoiceDate: invoiceCronMiss.invoiceDate,
        outcome: invoiceCronMiss.outcome,
        reason: invoiceCronMiss.reason,
      })
      .from(invoiceCronMiss)
    const named = await db
      .select({ id: project.id, code: project.code })
      .from(project)
    const codeOf = (id: string) => named.find((p) => p.id === id)?.code
    expect(
      misses
        .map((m) => ({ ...m, projectId: codeOf(m.projectId) }))
        .sort((a, b) => a.projectId!.localeCompare(b.projectId!))
    ).toEqual([
      {
        projectId: "99-201",
        invoiceDate: today,
        outcome: "skipped",
        reason: outcome(body, "99-201")!.reason,
      },
      {
        projectId: "99-202",
        invoiceDate: today,
        outcome: "failed",
        reason: outcome(body, "99-202")!.reason,
      },
    ])
  })

  it("clears the day's miss once a later attempt creates the invoice", async () => {
    await clock(new Date().toISOString())
    const today = londonDate(NOW())
    await addProject({
      code: "99-204",
      name: "Retried",
      anchor: today,
      entryStart: yesterdayAt(9, today),
    })
    await db.insert(syncLock).values({
      id: "invoice",
      token: randomUUID(),
      lockedUntil: new Date(Date.now() + 60 * 60_000),
    })
    await run()
    expect(await db.select().from(invoiceCronMiss)).toHaveLength(1)

    await db.delete(syncLock).where(eq(syncLock.id, "invoice"))
    const { body } = await run()

    expect(outcome(body, "99-204")).toMatchObject({ outcome: "created" })
    expect(await db.select().from(invoiceCronMiss)).toEqual([])
  })
  it("skips a project while another invoice is being created, and answers 200", async () => {
    await clock(new Date().toISOString())
    const today = londonDate(NOW())
    await addProject({
      code: "99-205",
      name: "Busy",
      anchor: today,
      entryStart: yesterdayAt(9, today),
    })
    await db.insert(syncLock).values({
      id: "invoice",
      token: randomUUID(),
      lockedUntil: new Date(Date.now() + 60 * 60_000),
    })

    const { status, body } = await run()

    expect(status).toBe(200)
    expect(outcome(body, "99-205")).toMatchObject({
      outcome: "skipped",
      reason: "Another invoice was being created.",
    })
    expect(xeroPosts()).toEqual([])
  })

  it("still invoices a project with a timer running, and says whose", async () => {
    await clock(new Date().toISOString())
    const today = londonDate(NOW())
    const { entryId } = await addProject({
      code: "99-204",
      name: "Running",
      anchor: today,
      entryStart: yesterdayAt(9, today),
    })
    const [entry] = await db
      .select()
      .from(solidtimeTimeEntry)
      .where(eq(solidtimeTimeEntry.id, entryId))
    await db.insert(solidtimeTimeEntry).values({
      ...entry,
      id: randomUUID(),
      start: yesterdayAt(13, today),
      end: null,
      durationSeconds: 0,
    })

    const { status, body } = await run()

    expect(status).toBe(200)
    expect(outcome(body, "99-204")).toMatchObject({
      outcome: "created",
      invoiceNumber: "99-204-I01",
      warnings: [expect.stringContaining("Alice Example")],
    })
  })
})

describe("GET /api/cron/invoices: the calendar", () => {
  const entryStart = new Date("2026-06-10T09:00:00Z")

  it("counts the London date: 23:30 UTC the day before is already the invoice date in summer", async () => {
    await clock("2026-06-14T23:30:00Z")
    await addProject({
      code: "99-301",
      name: "Summer",
      anchor: "2026-06-15",
      entryStart,
    })

    const { body } = await run()

    expect(body.date).toBe("2026-06-15")
    expect(outcome(body, "99-301")).toMatchObject({ outcome: "created" })
  })

  it("bills time logged earlier on the invoice date when the sync is current", async () => {
    await clock("2026-12-14T18:30:00Z")
    const { projectId, entryId } = await addProject({
      code: "99-302",
      name: "Same day",
      anchor: "2026-12-14",
      entryStart: new Date("2026-12-14T09:00:00Z"),
    })

    const { body } = await run()

    expect(outcome(body, "99-302")).toMatchObject({ outcome: "created" })
    const [created] = await db
      .select()
      .from(invoiceRun)
      .where(eq(invoiceRun.projectId, projectId))
    expect(created.cutoffAt).toEqual(new Date("2026-12-14T18:30:00Z"))
    expect(
      await db
        .select({ entryId: invoiceRunEntry.timeEntryId })
        .from(invoiceRunEntry)
        .where(eq(invoiceRunEntry.runId, created.id))
    ).toEqual([{ entryId }])
  })

  it("bills only up to the last complete sync, leaving later time for the next invoice", async () => {
    await clock("2026-12-14T18:30:00Z")
    const morning = new Date("2026-12-14T05:00:00Z")
    await db.update(syncCursor).set({ lastCompletedAt: morning })
    await db.update(syncRun).set({ finishedAt: morning })
    const { projectId, entryId } = await addProject({
      code: "99-505",
      name: "Morning",
      anchor: "2026-12-14",
      entryStart: new Date("2026-12-13T09:00:00Z"),
    })
    const [entry] = await db
      .select()
      .from(solidtimeTimeEntry)
      .where(eq(solidtimeTimeEntry.id, entryId))
    const laterId = randomUUID()
    await db.insert(solidtimeTimeEntry).values({
      ...entry,
      id: laterId,
      start: new Date("2026-12-14T09:00:00Z"),
      end: new Date("2026-12-14T12:00:00Z"),
      durationSeconds: 3 * 3600,
    })

    const { body } = await run()

    expect(outcome(body, "99-505")).toMatchObject({ outcome: "created" })
    const [created] = await db
      .select()
      .from(invoiceRun)
      .where(eq(invoiceRun.projectId, projectId))
    expect(created.cutoffAt).toEqual(morning)
    expect(
      await db
        .select({ entryId: invoiceRunEntry.timeEntryId })
        .from(invoiceRunEntry)
        .where(eq(invoiceRunEntry.runId, created.id))
    ).toEqual([{ entryId }])
    const next = await previewInvoice(projectId, new Date())
    expect(next.entries.map((e) => e.id)).toEqual([laterId])
  })

  it("is not yet the invoice date at 22:30 UTC the day before", async () => {
    await clock("2026-06-14T22:30:00Z")
    await addProject({
      code: "99-301",
      name: "Summer",
      anchor: "2026-06-16",
      entryStart,
    })

    const { body } = await run()

    expect(outcome(body, "99-301")).toMatchObject({ outcome: "skipped" })
    expect(xeroPosts()).toHaveLength(0)
  })

  it("honours an extra date and a skipped date, as the forecast does", async () => {
    await clock("2026-06-15T10:00:00Z")
    const skipped = await addProject({
      code: "99-401",
      name: "Skipped",
      anchor: "2026-06-15",
      entryStart,
    })
    const extra = await addProject({
      code: "99-402",
      name: "Extra",
      anchor: "2026-06-16",
      entryStart,
    })
    await db
      .update(project)
      .set({ skippedInvoiceDates: ["2026-06-15"] })
      .where(eq(project.id, skipped.projectId))
    await db
      .update(project)
      .set({ extraInvoiceDates: ["2026-06-15"] })
      .where(eq(project.id, extra.projectId))

    const { body } = await run()

    expect(outcome(body, "99-401")).toMatchObject({ outcome: "skipped" })
    expect(outcome(body, "99-402")).toMatchObject({ outcome: "created" })
  })
})
