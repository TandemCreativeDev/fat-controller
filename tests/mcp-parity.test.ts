import { randomUUID } from "node:crypto"
import { readdirSync } from "node:fs"
import { join, relative, sep } from "node:path"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { db } from "@/db"
import {
  contractorBill,
  invoiceCronMiss,
  invoiceRun,
  invoiceRunDeferredEntry,
  invoiceRunEntry,
  payRate,
  person,
  settings,
  solidtimeTimeEntry,
  xeroInvoice,
  xeroPayment,
} from "@/db/schema"
import { addDays, londonDate } from "@/lib/forecast"
import { settingKeys } from "@/lib/settings"
import { ALLOWED } from "@/lib/mcp/access"
import {
  FORECAST_SECTIONS,
  NESTED,
  PAGES,
  SETTINGS,
  TOOLS,
  WRITE_TOOLS,
  isDeeper,
  isHidden,
} from "@/lib/mcp/coverage"
import { DICTIONARY } from "@/lib/mcp/glossary"
import { createServer } from "@/lib/mcp/server"
import { ALICE, addProject, seedBase } from "./invoice-stub"

/**
 * The app and the MCP analyst move together: a page, table or setting added to
 * one without the other fails here (fields, nested fields and settings also fail
 * the typecheck, through src/lib/mcp/coverage.ts).
 */

const APP = join(process.cwd(), "src", "app", "(app)")

function pageRoutes(dir = APP): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name)
    if (e.isDirectory()) return pageRoutes(path)
    if (e.name !== "page.tsx") return []
    const route = relative(APP, dir).split(sep).filter(Boolean).join("/")
    return [`/${route}`]
  })
}

/** Every object at a dot path of a tool's result, walking through arrays. */
function objectsAt(root: unknown, path: string): Record<string, unknown>[] {
  let level: unknown[] = [root]
  for (const key of path ? path.split(".") : [])
    level = level
      .flatMap((v) =>
        typeof v === "object" && v !== null
          ? [(v as Record<string, unknown>)[key]]
          : []
      )
      .flat()
  return level
    .flat()
    .filter(
      (v): v is Record<string, unknown> => typeof v === "object" && v !== null
    )
}

const isObject = (v: unknown) =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** An object, or an array holding one: what needs a shape of its own. */
const holdsObjects = (v: unknown) =>
  Array.isArray(v) ? v.some(isObject) : isObject(v)

const client = new Client({ name: "parity", version: "1" })

beforeAll(async () => {
  const [a, b] = InMemoryTransport.createLinkedPair()
  const server = createServer({
    userId: "parity",
    name: "Parity",
    clientId: null,
  })
  await Promise.all([server.connect(a), client.connect(b)])
})
afterAll(() => client.close())

describe("MCP parity with the app", () => {
  it("maps every app page to the tools that cover it", () => {
    expect(pageRoutes().sort()).toEqual(Object.keys(PAGES).sort())
  })

  it("only maps pages to tools that exist", () => {
    for (const [route, tools] of Object.entries(PAGES)) {
      if (isHidden(tools)) {
        expect(tools.hidden, route).not.toBe("")
        continue
      }
      expect(tools.length, route).toBeGreaterThan(0)
      for (const t of tools) expect(TOOLS, route).toContain(t)
    }
  })

  it("registers exactly the tools in the registry, read-only unless listed as writes", async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual([...TOOLS])
    const writes: readonly string[] = WRITE_TOOLS
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint, t.name).toBe(!writes.includes(t.name))
      if (writes.includes(t.name))
        expect(t.annotations?.destructiveHint, t.name).toBe(false)
    }
  })

  it("explains every readable table and view in the data dictionary", () => {
    const missing = ALLOWED.filter((t) => {
      const prefix = `${t.split("_")[0]}_*`
      return !DICTIONARY.includes(t) && !DICTIONARY.includes(prefix)
    })
    expect(missing).toEqual([])
  })

  it("has a decision for every setting, and get_settings returns the shown ones", async () => {
    expect(Object.keys(SETTINGS).sort()).toEqual([...settingKeys].sort())
    const res = await client.callTool({ name: "get_settings", arguments: {} })
    const text = (res.content as { type: string; text: string }[])[0].text
    const shown = Object.entries(SETTINGS)
      .filter(([, v]) => !isHidden(v))
      .map(([k]) => k)
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(shown.sort())
  })

  describe("nested fields", () => {
    const results = new Map<string, unknown>()

    beforeAll(async () => {
      const now = new Date()
      await seedBase(now)
      await db.delete(xeroPayment)
      const today = londonDate(now)
      const { projectId, entryId } = await addProject({
        code: "99-701",
        name: "Parity example",
        anchor: today,
        entryStart: new Date(`${addDays(today, -4)}T09:00:00Z`),
      })
      // A second project with no Xero contact, for a preview's problems and
      // the invoice the cron could not create.
      const { projectId: noContact } = await addProject({
        code: "99-702",
        name: "Parity without contact",
        anchor: today,
        contact: false,
        entryStart: new Date(`${addDays(today, -4)}T09:00:00Z`),
      })
      await db.insert(invoiceCronMiss).values({
        projectId: noContact,
        invoiceDate: today,
        outcome: "skipped",
        reason: "The project has no Xero contact.",
      })
      const operating = randomUUID()
      await db.insert(settings).values({
        key: "bank_account_roles",
        value: { [operating]: "operating" },
      })
      const raised = async (
        number: string,
        date: string,
        paidOn = addDays(today, -1)
      ) => {
        const invoiceId = randomUUID()
        await db.insert(xeroInvoice).values({
          invoiceId,
          type: "ACCREC",
          invoiceNumber: number,
          date,
          status: "PAID",
          subTotal: "400.00",
          totalTax: "0.00",
          total: "400.00",
          amountDue: "0.00",
          amountPaid: "400.00",
          raw: {},
        })
        await db.insert(xeroPayment).values({
          paymentId: randomUUID(),
          invoiceId,
          paymentType: "ACCRECPAYMENT",
          date: paidOn,
          amount: "400.00",
          bankAccountId: operating,
          status: "AUTHORISED",
          raw: {},
        })
        return invoiceId
      }
      const byLedger = await raised("99-701-I01", addDays(today, -3))
      await raised("99-701-I02", addDays(today, -2))
      // Paid in an earlier month, for the bank's cash history.
      await raised("99-701-I00", addDays(today, -45), addDays(today, -40))
      const [run] = await db
        .insert(invoiceRun)
        .values({
          projectId,
          windowFrom: new Date("2026-01-01T00:00:00Z"),
          windowTo: new Date(`${addDays(today, -3)}T23:00:00Z`),
          cutoffAt: new Date(`${addDays(today, -3)}T23:00:00Z`),
          status: "created",
          source: "reconciled",
          xeroInvoiceId: byLedger,
          xeroInvoiceNumber: "99-701-I01",
          totalGbp: "400.00",
        })
        .returning({ id: invoiceRun.id })
      await db.insert(invoiceRunEntry).values({
        runId: run.id,
        timeEntryId: entryId,
        durationSeconds: 8 * 3600,
      })
      await db.insert(invoiceRunDeferredEntry).values({
        runId: run.id,
        timeEntryId: randomUUID(),
        userId: ALICE,
        startedAt: new Date(`${addDays(today, -3)}T09:00:00Z`),
      })
      // Time since the run: a finished day for the preview's lines, and a
      // timer still running for its warning.
      const [entry] = await db
        .select()
        .from(solidtimeTimeEntry)
        .where(eq(solidtimeTimeEntry.id, entryId))
      await db.insert(solidtimeTimeEntry).values([
        {
          ...entry,
          id: randomUUID(),
          start: new Date(`${addDays(today, -1)}T09:00:00Z`),
          end: new Date(`${addDays(today, -1)}T17:00:00Z`),
        },
        {
          ...entry,
          id: randomUUID(),
          start: new Date(`${addDays(today, -1)}T18:00:00Z`),
          end: null,
          durationSeconds: 0,
        },
      ])
      const [contractor] = await db
        .insert(person)
        .values({ name: "Parity Contractor", kind: "contractor" })
        .returning({ id: person.id })
      await db
        .insert(payRate)
        .values({ personId: contractor.id, dayRateGbp: "300.00" })
      await db.insert(contractorBill).values({
        personId: contractor.id,
        issuedOn: addDays(today, -2),
        periodStart: addDays(today, -30),
        periodEnd: addDays(today, -2),
        amountGbp: "300.00",
        dueOn: addDays(today, 28),
      })

      for (const name of new Set(NESTED.map((s) => s.tool))) {
        const res = await client.callTool({
          name,
          arguments:
            name === "get_forecast" ? { sections: [...FORECAST_SECTIONS] } : {},
        })
        const text = (res.content as { type: string; text: string }[])[0].text
        expect(res.isError, `${name}: ${text}`).toBeFalsy()
        results.set(name, JSON.parse(text))
      }
    })

    it("only maps shapes to tools that exist, with a reason for each hidden field", () => {
      for (const s of NESTED) {
        expect(TOOLS, s.path).toContain(s.tool)
        for (const [field, v] of Object.entries(s.fields)) {
          if (isHidden(v)) expect(v.hidden, field).not.toBe("")
          if (isDeeper(v)) expect(v.deeper, field).not.toBe("")
        }
      }
    })

    it.each(NESTED.map((s) => [`${s.tool} ${s.path || "(root)"}`, s] as const))(
      "%s: every field the tool returns is mapped, and no hidden one is",
      (_, s) => {
        const objects = objectsAt(results.get(s.tool), s.path)
        const returned = new Set(objects.flatMap(Object.keys))
        const shown = Object.entries(s.fields)
          .filter(([, v]) => !isHidden(v))
          .map(([k]) => k)
        const hidden = Object.entries(s.fields)
          .filter(([, v]) => isHidden(v))
          .map(([k]) => k)
        expect([...returned].filter((k) => !shown.includes(k))).toEqual([])
        expect(hidden.filter((k) => returned.has(k))).toEqual([])

        const shaped = new Set(
          NESTED.filter((n) => n.tool === s.tool).map((n) => n.path)
        )
        const unshaped = [...returned].filter(
          (k) =>
            !shaped.has(s.path ? `${s.path}.${k}` : k) &&
            !isDeeper(s.fields[k]) &&
            objects.some((o) => holdsObjects(o[k]))
        )
        expect(unshaped, "fields holding objects need a shape").toEqual([])
      }
    )

    it("is checked against real output, not empty lists", () => {
      // The seed has no reserve withdrawals, unmatched payments, costs or
      // payroll; the typecheck and the live check cover these.
      const emptyInSeed = new Set([
        "get_forecast runningCosts.recurring",
        "get_forecast runningCosts.recurring.charges",
        "get_forecast runningCosts.single",
        "get_forecast runningCosts.single.charges",
        "get_forecast reserveWithdrawals",
        "get_forecast unlinkedPayments",
        "get_pnl costsByAccount",
        "get_staff_pay staff",
      ])
      const empty = NESTED.map((s) => `${s.tool} ${s.path}`).filter(
        (key, i) =>
          !emptyInSeed.has(key) &&
          objectsAt(results.get(NESTED[i].tool), NESTED[i].path).length === 0
      )
      expect(empty).toEqual([])
    })
  })
})
