import { randomUUID } from "node:crypto"

import { sql } from "drizzle-orm"

import { db } from "@/db"
import {
  project,
  projectSolidtime,
  settings,
  solidtimeMember,
  solidtimeProject,
  solidtimeTimeEntry,
  syncCursor,
  syncRun,
  xeroConnection,
  xeroItem,
} from "@/db/schema"
import { env } from "@/env"
import { encrypt, parseKey } from "@/lib/crypto"

/** Stubs for Xero and Solidtime, and the rows a project needs to be invoiced. Invented data only. */

export const ALICE = "eeeeeeee-0005-4000-8000-000000000001"
export const CONTACT = "eeeeeeee-0003-4000-8000-000000000001"
const TENANT = "eeeeeeee-0002-4000-8000-000000000001"

export type Call = { method: string; url: URL; body: unknown }

let calls: Call[] = []
let rejectPrefixes: string[] = []
let entryTags = new Map<string, string[]>()
let entryStarts = new Map<string, Date>()

export const xeroPosts = () =>
  calls.filter(
    (c) => c.method === "POST" && c.url.pathname.endsWith("/Invoices")
  )
export const allCalls = () => calls
/** A POST to Xero whose invoice number starts with one of these answers 400. */
export const rejectInvoicesStartingWith = (...prefixes: string[]) => {
  rejectPrefixes = prefixes
}

export function respond(input: string | URL, init?: RequestInit) {
  const url = new URL(String(input))
  const method = init?.method ?? "GET"
  const body = init?.body ? JSON.parse(String(init.body)) : undefined
  calls.push({ method, url, body })
  const path = url.pathname

  if (url.host === "api.xero.com") {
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
      if (rejectPrefixes.some((p) => body.InvoiceNumber.startsWith(p)))
        return new Response("invalid", { status: 400 })
      return Response.json({
        Invoices: [
          {
            InvoiceID: randomUUID(),
            InvoiceNumber: body.InvoiceNumber,
            Reference: body.Reference,
            Status: "DRAFT",
          },
        ],
      })
    }
    return Response.json({ Invoices: [], pagination: { pageCount: 1 } })
  }
  if (path.endsWith("/tags")) {
    if (method === "POST")
      return Response.json({
        data: { id: `tag-${body.name}`, name: body.name },
      })
    return Response.json({ data: [], meta: { last_page: 1 } })
  }
  if (path.endsWith("/time-entries")) {
    if (method === "PATCH") {
      for (const id of body.ids) entryTags.set(id, body.changes.tags)
      return Response.json({ success: body.ids, error: [] })
    }
    const from = new Date(url.searchParams.get("start")!)
    const listed = [...entryTags].filter(
      ([id]) => entryStarts.get(id)! >= from
    )
    return Response.json({
      data: listed.map(([id, tags]) => ({ id, tags })),
      meta: { total: listed.length },
    })
  }
  return new Response("unexpected", { status: 500 })
}

export async function resetStubs() {
  calls = []
  rejectPrefixes = []
  entryTags = new Map()
  entryStarts = new Map()
}

const TABLES = [
  "invoice_run",
  "invoice_run_entry",
  "person",
  "project",
  "project_solidtime",
  "solidtime_time_entry",
  "solidtime_member",
  "solidtime_project",
  "xero_connection",
  "xero_item",
  "xero_invoice",
  "xero_invoice_line",
  "sync_cursor",
  "sync_run",
  "sync_lock",
  "settings",
  '"user"',
]

/** Empty the tables, then add a Xero connection, the DAY item, a member and fresh syncs as of `now`. */
export async function seedBase(now: Date) {
  await db.execute(
    sql.raw(`truncate ${TABLES.join(", ")} restart identity cascade`)
  )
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
  await db.insert(solidtimeMember).values({
    id: randomUUID(),
    userId: ALICE,
    name: "Alice Example",
    raw: {},
  })
  await db.insert(xeroItem).values({
    itemId: randomUUID(),
    code: "DAY",
    name: "Day rate",
    isSold: true,
    salesUnitPrice: "400.0000",
    raw: {},
  })
  await db
    .insert(syncCursor)
    .values({ resource: "invoices", lastCompletedAt: now })
  await db
    .insert(syncRun)
    .values({ trigger: "cron", resource: "solidtime", finishedAt: now })
}

/** A client project billing item DAY at £400, with its own Solidtime project and one finished entry. */
export async function addProject(o: {
  code: string
  name: string
  anchor: string
  active?: boolean
  contact?: boolean
  entryStart: Date
}) {
  const [p] = await db
    .insert(project)
    .values({
      code: o.code,
      name: o.name,
      active: o.active ?? true,
      xeroContactId: o.contact === false ? null : CONTACT,
      chargeRateGbp: "400.00",
      xeroItemCode: "DAY",
      invoiceAnchorDate: o.anchor,
      invoiceIntervalDays: 14,
    })
    .returning({ id: project.id })
  const stId = randomUUID()
  await db
    .insert(solidtimeProject)
    .values({ id: stId, name: o.name, raw: { billable_rate: 5333 } })
  await db
    .insert(projectSolidtime)
    .values({ solidtimeProjectId: stId, projectId: p.id })
  const entryId = randomUUID()
  await db.insert(solidtimeTimeEntry).values({
    id: entryId,
    userId: ALICE,
    projectId: stId,
    start: o.entryStart,
    end: new Date(o.entryStart.getTime() + 8 * 3600_000),
    durationSeconds: 8 * 3600,
    billable: true,
    type: "work",
    raw: {},
  })
  entryTags.set(entryId, [])
  entryStarts.set(entryId, o.entryStart)
  return { projectId: p.id, entryId }
}
