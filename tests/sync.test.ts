import { randomUUID } from "node:crypto"

import { eq, sql } from "drizzle-orm"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

import { db, pool } from "@/db"
import {
  accountGroup,
  invoiceRun,
  invoiceRunEntry,
  invoiceRunReleasedEntry,
  syncCursor,
  syncLock,
  project,
  syncRun,
  xeroConnection,
  xeroInvoice,
  xeroInvoiceLine,
  xeroItem,
} from "@/db/schema"
import { env } from "@/env"
import { encrypt, parseKey } from "@/lib/crypto"
import { resetThrottle } from "@/lib/xero/client"
import { runSync } from "@/lib/xero/sync"

const TENANT = "a3b2c1d0-0000-4000-8000-000000000001"
const ms = (iso: string) => `/Date(${Date.parse(iso)}+0000)/`

function invoice(n: number, updated: string) {
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
  return {
    InvoiceID: id,
    Type: "ACCREC",
    InvoiceNumber: `INV-${n}`,
    Contact: { ContactID: "11111111-1111-4111-8111-111111111111" },
    DateString: "2026-01-15T00:00:00",
    Status: "AUTHORISED",
    SubTotal: 100,
    TotalTax: 20,
    Total: 120,
    UpdatedDateUTC: ms(updated),
    LineItems: [
      {
        LineItemID: randomUUID(),
        AccountCode: "200",
        LineAmount: 100,
        TaxAmount: 20,
      },
    ],
  }
}

const ACCOUNTS = [
  {
    AccountID: "aaaaaaaa-0000-4000-8000-000000000001",
    Name: "Sales",
    Type: "REVENUE",
    Class: "REVENUE",
  },
  {
    AccountID: "aaaaaaaa-0000-4000-8000-000000000002",
    Name: "Salaries",
    Type: "OVERHEADS",
    Class: "EXPENSE",
  },
  {
    AccountID: "aaaaaaaa-0000-4000-8000-000000000003",
    Name: "Software",
    Type: "OVERHEADS",
    Class: "EXPENSE",
  },
]

const item = (n: number, price: number) => ({
  ItemID: `bbbbbbbb-0000-4000-8000-00000000000${n}`,
  Code: `ITEM-${n}`,
  Name: `Item ${n}`,
  IsSold: true,
  SalesDetails: { UnitPrice: price, TaxType: "OUTPUT2" },
  UpdatedDateUTC: ms("2026-02-01T10:00:00Z"),
})
let items = [item(1, 100), item(2, 250)]

type Call = {
  path: string
  page: string | null
  ifModifiedSince: string | null
}
let calls: Call[] = []
let invoicePages: Record<number, unknown[]> = {}
let histories: Record<string, { Changes: string; DateUTC: string }[]> = {}

function mockXero() {
  calls = []
  resetThrottle()
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const headers = new Headers(init?.headers)
      const path = url.pathname.replace("/api.xro/2.0/", "")
      calls.push({
        path,
        page: url.searchParams.get("page"),
        ifModifiedSince: headers.get("If-Modified-Since"),
      })
      expect(headers.get("xero-tenant-id")).toBe(TENANT)
      const history = /^Invoices\/(.+)\/History$/.exec(path)
      if (history)
        return Response.json({ HistoryRecords: histories[history[1]] ?? [] })
      const body: Record<string, unknown> = {
        Organisation: {
          Organisations: [
            {
              OrganisationID: randomUUID(),
              Name: "Demo Co",
              BaseCurrency: "GBP",
            },
          ],
        },
        Invoices: {
          Invoices:
            invoicePages[Number(url.searchParams.get("page") ?? 1)] ?? [],
        },
        Accounts: { Accounts: ACCOUNTS },
        Items: { Items: items },
      }
      const key = path === "Organisation" ? "Organisation" : path
      return Response.json(body[key] ?? { [path]: [] })
    })
  )
}

beforeEach(async () => {
  await db.execute(
    sql`truncate sync_lock, project, xero_connection, sync_cursor, sync_run, xero_invoice, xero_invoice_line, xero_organisation, xero_account, xero_item, account_group, xero_pnl_line, xero_report_snapshot, settings restart identity cascade`
  )
  const key = parseKey(env.TOKEN_ENCRYPTION_KEY!)
  await db.insert(xeroConnection).values({
    tenantId: TENANT,
    tenantName: "Demo Co",
    refreshTokenEnc: encrypt("refresh", key),
    accessTokenEnc: encrypt("access", key),
    accessTokenExpiresAt: new Date(Date.now() + 30 * 60_000),
    scopes: "",
  })
  invoicePages = {}
  histories = {}
  items = [item(1, 100), item(2, 250)]
  mockXero()
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
})

describe("runSync", () => {
  it("refuses while another sync holds the lock, and lets go when it finishes", async () => {
    await db.insert(syncLock).values({
      token: randomUUID(),
      lockedUntil: new Date(Date.now() + 60_000),
    })
    expect((await runSync("manual", 60_000)).status).toBe("busy")

    await db.delete(syncLock)
    expect((await runSync("manual", 60_000)).status).toBe("done")
    expect((await runSync("manual", 60_000)).status).toBe("done")
  })

  it("takes over a lock left behind by a sync that died", async () => {
    await db.insert(syncLock).values({
      token: randomUUID(),
      lockedUntil: new Date(Date.now() - 1_000),
    })
    expect((await runSync("manual", 60_000)).status).toBe("done")
  })

  it("backfills every page, stores lines, and advances the cursor", async () => {
    invoicePages = {
      1: Array.from({ length: 100 }, (_, i) =>
        invoice(i + 1, "2026-02-01T10:00:00Z")
      ),
      2: Array.from({ length: 50 }, (_, i) =>
        invoice(
          i + 101,
          i === 49 ? "2026-03-05T08:30:00Z" : "2026-02-01T10:00:00Z"
        )
      ),
    }

    const result = await runSync("manual", 60_000)

    expect(result.status).toBe("done")
    const invoiceCalls = calls.filter((c) => c.path === "Invoices")
    expect(invoiceCalls.map((c) => c.page)).toEqual(["1", "2"])
    expect(invoiceCalls.every((c) => c.ifModifiedSince === null)).toBe(true)

    const [{ n }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(xeroInvoice)
    const [{ l }] = await db
      .select({ l: sql<number>`count(*)::int` })
      .from(xeroInvoiceLine)
    expect(n).toBe(150)
    expect(l).toBe(150)

    const [cursor] = await db
      .select()
      .from(syncCursor)
      .where(eq(syncCursor.resource, "invoices"))
    expect(cursor.nextPage).toBeNull()
    expect(cursor.modifiedSince?.toISOString()).toBe("2026-03-05T08:30:00.000Z")

    const runs = await db.select().from(syncRun)
    expect(runs.find((r) => r.resource === "invoices")).toMatchObject({
      rowsChanged: 150,
      apiCalls: 2,
      error: null,
    })
  })

  it("sends If-Modified-Since on the next pass and replaces changed lines", async () => {
    invoicePages = { 1: [invoice(1, "2026-02-01T10:00:00Z")] }
    await runSync("manual", 60_000)

    const changed = invoice(1, "2026-04-01T09:00:00Z")
    changed.LineItems.push({
      LineItemID: randomUUID(),
      AccountCode: "201",
      LineAmount: 5,
      TaxAmount: 1,
    })
    invoicePages = { 1: [changed] }
    mockXero()
    await runSync("manual", 60_000)

    const call = calls.find((c) => c.path === "Invoices")
    expect(call?.ifModifiedSince).toBe("2026-02-01T10:00:00")
    const lines = await db.select().from(xeroInvoiceLine)
    expect(lines.map((x) => x.accountCode).sort()).toEqual(["200", "201"])
  })

  it("resumes a part-way pass from the saved page", async () => {
    await db.insert(syncCursor).values({ resource: "invoices", nextPage: 3 })
    invoicePages = { 3: [invoice(301, "2026-02-01T10:00:00Z")] }

    await runSync("manual", 60_000)

    expect(
      calls.filter((c) => c.path === "Invoices").map((c) => c.page)
    ).toEqual(["3"])
  })

  it("refuses to run twice at once", async () => {
    const [a, b] = await Promise.all([
      runSync("manual", 60_000),
      runSync("manual", 60_000),
    ])
    expect([a.status, b.status].sort()).toEqual(["busy", "done"])
  })

  it("auto-groups synced accounts and never calls Xero's P&L report", async () => {
    await runSync("manual", 60_000)
    const groups = await db.select().from(accountGroup)
    expect(
      Object.fromEntries(groups.map((g) => [g.accountId, g.group]))
    ).toEqual({
      [ACCOUNTS[0].AccountID]: "sales",
      [ACCOUNTS[1].AccountID]: "people",
      [ACCOUNTS[2].AccountID]: "other",
    })
    expect(calls.some((c) => c.path.includes("ProfitAndLoss"))).toBe(false)
  })

  it("keeps a director's manual account group through re-syncs", async () => {
    await runSync("manual", 60_000)
    await db
      .update(accountGroup)
      .set({ group: "other", source: "manual" })
      .where(eq(accountGroup.accountId, ACCOUNTS[1].AccountID))
    await db
      .update(syncCursor)
      .set({ modifiedSince: null })
      .where(eq(syncCursor.resource, "accounts"))
    mockXero()
    await runSync("cron", 60_000)
    const [g] = await db
      .select()
      .from(accountGroup)
      .where(eq(accountGroup.accountId, ACCOUNTS[1].AccountID))
    expect(g).toMatchObject({ group: "other", source: "manual" })
  })

  it("stores Xero items and updates a changed price in place", async () => {
    await runSync("manual", 60_000)
    expect(
      (await db.select().from(xeroItem)).map((r) => r.salesUnitPrice).sort()
    ).toEqual(["100.0000", "250.0000"])

    items = [item(1, 120), item(2, 250)]
    mockXero()
    await runSync("cron", 60_000)

    const rows = await db.select().from(xeroItem)
    expect(rows).toHaveLength(2)
    expect(rows.find((r) => r.code === "ITEM-1")?.salesUnitPrice).toBe(
      "120.0000"
    )
  })

  it("stores each line's item code, and the sent time of a project's invoice once", async () => {
    await db.insert(project).values({ code: "99-901", name: "Example Build" })
    const withItem = (n: number, number: string, status = "AUTHORISED") => {
      const inv = invoice(n, "2026-02-01T10:00:00Z")
      return {
        ...inv,
        InvoiceNumber: number,
        Status: status,
        SentToContact: true,
        LineItems: [{ ...inv.LineItems[0], ItemCode: "DAY" }],
      }
    }
    const sentTwice = withItem(1, "99-901-I01")
    const unsent = withItem(2, "99-901-I02")
    const other = withItem(3, "88-801-I01")
    const draft = withItem(4, "99-901-I03", "DRAFT")
    // Xero leaves SentToContact out of an invoice it never sent.
    const neverSent = {
      ...withItem(5, "99-901-I04", "PAID"),
      SentToContact: undefined,
    }
    invoicePages = { 1: [sentTwice, unsent, other, draft, neverSent] }
    histories = {
      [sentTwice.InvoiceID]: [
        { Changes: "Invoice Sent", DateUTC: ms("2026-02-03T09:00:00Z") },
        { Changes: "Invoice Sent", DateUTC: ms("2026-02-05T09:00:00Z") },
      ],
      [unsent.InvoiceID]: [
        { Changes: "Invoice Sent", DateUTC: ms("2026-02-03T09:00:00Z") },
        { Changes: "Invoice Unsent", DateUTC: ms("2026-02-04T09:00:00Z") },
      ],
    }

    await runSync("manual", 60_000)

    const stored = await db.select().from(xeroInvoice)
    const sentAt = (id: string) =>
      stored.find((i) => i.invoiceId === id)?.sentAt?.toISOString() ?? null
    expect(sentAt(sentTwice.InvoiceID)).toBe("2026-02-05T09:00:00.000Z")
    expect(sentAt(unsent.InvoiceID)).toBeNull()
    expect(
      (await db.select().from(xeroInvoiceLine)).map((l) => l.itemCode)
    ).toEqual(["DAY", "DAY", "DAY", "DAY", "DAY"])
    const asked = (id: string) =>
      calls.filter((c) => c.path === `Invoices/${id}/History`).length
    expect(asked(sentTwice.InvoiceID)).toBe(1)
    expect(asked(unsent.InvoiceID)).toBe(1)
    expect(asked(other.InvoiceID)).toBe(0)
    expect(asked(draft.InvoiceID)).toBe(0)
    expect(asked(neverSent.InvoiceID)).toBe(0)

    mockXero()
    invoicePages = {
      1: [
        {
          ...sentTwice,
          Status: "PAID",
          UpdatedDateUTC: ms("2026-03-01T00:00:00Z"),
        },
      ],
    }
    await runSync("cron", 60_000)

    expect(asked(sentTwice.InvoiceID)).toBe(0)
    expect(asked(unsent.InvoiceID)).toBe(1)
    expect(asked(neverSent.InvoiceID)).toBe(0)
    const [after] = await db
      .select()
      .from(xeroInvoice)
      .where(eq(xeroInvoice.invoiceId, sentTwice.InvoiceID))
    expect(after).toMatchObject({ status: "PAID" })
    expect(after.sentAt?.toISOString()).toBe("2026-02-05T09:00:00.000Z")
  })

  it.each(["DELETED", "VOIDED"])(
    "releases the app's run once Xero returns its invoice as %s",
    async (status) => {
      const [{ id: projectId }] = await db
        .insert(project)
        .values({ code: "99-901", name: "Example Build" })
        .returning({ id: project.id })
      const draft = {
        ...invoice(1, "2026-02-01T10:00:00Z"),
        InvoiceNumber: "99-901-I01",
        Status: "DRAFT",
      }
      const [run] = await db
        .insert(invoiceRun)
        .values({
          projectId,
          windowFrom: new Date("2026-01-01T00:00:00Z"),
          windowTo: new Date("2026-01-31T23:59:59Z"),
          cutoffAt: new Date("2026-01-31T23:59:59Z"),
          status: "created",
          source: "manual",
          xeroInvoiceId: draft.InvoiceID,
          xeroInvoiceNumber: draft.InvoiceNumber,
          totalGbp: "100.00",
        })
        .returning({ id: invoiceRun.id })
      const entryIds = [randomUUID(), randomUUID()]
      await db.insert(invoiceRunEntry).values(
        entryIds.map((timeEntryId) => ({
          runId: run.id,
          timeEntryId,
          durationSeconds: 3600,
        }))
      )
      const runNow = async () =>
        (await db.select().from(invoiceRun).where(eq(invoiceRun.id, run.id)))[0]
      const releaseStep = (r: Awaited<ReturnType<typeof runSync>>) =>
        r.status === "busy"
          ? undefined
          : r.steps.find((s) => s.resource === "invoice_release")

      invoicePages = { 1: [draft] }
      expect(releaseStep(await runSync("manual", 60_000))).toMatchObject({
        rows: 0,
      })
      expect((await runNow()).status).toBe("created")

      mockXero()
      invoicePages = {
        1: [
          {
            ...draft,
            Status: status,
            UpdatedDateUTC: ms("2026-03-01T00:00:00Z"),
          },
        ],
      }
      expect(releaseStep(await runSync("cron", 60_000))).toMatchObject({
        rows: 1,
        complete: true,
      })

      expect(await runNow()).toMatchObject({
        status: "released",
        xeroInvoiceNumber: "99-901-I01",
      })
      expect(
        await db
          .select()
          .from(invoiceRunEntry)
          .where(eq(invoiceRunEntry.runId, run.id))
      ).toEqual([])
      expect(
        (
          await db
            .select({ id: invoiceRunReleasedEntry.timeEntryId })
            .from(invoiceRunReleasedEntry)
            .where(eq(invoiceRunReleasedEntry.runId, run.id))
        )
          .map((r) => r.id)
          .sort()
      ).toEqual([...entryIds].sort())
    }
  )

  it("drops an item deleted in Xero, even when a new one reuses its code", async () => {
    await runSync("manual", 60_000)
    items = [{ ...item(3, 90), Code: "ITEM-1" }]
    mockXero()
    const result = await runSync("cron", 60_000)
    expect(result.status).toBe("done")
    const rows = await db.select().from(xeroItem)
    expect(rows.map((r) => r.code)).toEqual(["ITEM-1"])
  })

  it("follows two items that swap codes", async () => {
    await runSync("manual", 60_000)
    items = [
      { ...item(1, 100), Code: "ITEM-2" },
      { ...item(2, 250), Code: "ITEM-1" },
    ]
    mockXero()
    expect((await runSync("cron", 60_000)).status).toBe("done")
    const rows = await db.select().from(xeroItem)
    expect(
      Object.fromEntries(rows.map((r) => [r.code, r.salesUnitPrice]))
    ).toEqual({ "ITEM-1": "250.0000", "ITEM-2": "100.0000" })
  })

  it("lets a new item take the code of one renamed in Xero", async () => {
    await runSync("manual", 60_000)
    items = [
      { ...item(3, 90), Code: "ITEM-1" },
      { ...item(1, 100), Code: "ITEM-1-OLD" },
      item(2, 250),
    ]
    mockXero()
    expect((await runSync("cron", 60_000)).status).toBe("done")
    const rows = await db.select().from(xeroItem)
    expect(
      Object.fromEntries(rows.map((r) => [r.code, r.itemId.slice(-1)]))
    ).toEqual({ "ITEM-1": "3", "ITEM-1-OLD": "1", "ITEM-2": "2" })
  })
})
