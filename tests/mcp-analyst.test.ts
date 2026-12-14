import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"

import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { eq } from "drizzle-orm"
import { Client } from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { db } from "@/db"
import {
  invoiceRun,
  invoiceRunEntry,
  settings,
  solidtimeTimeEntry,
  xeroInvoice,
} from "@/db/schema"
import { addDays, londonDate } from "@/lib/forecast"

import {
  ALLOWED,
  DENIED_ALL,
  SENSITIVE,
  analystRoleSql,
} from "@/lib/mcp/access"
import { createServer } from "@/lib/mcp/server"
import { explainReadOnly, runReadOnly } from "@/lib/mcp/sql"
import { TEST_DB_URL } from "./global-setup"
import { addProject, seedBase } from "./invoice-stub"

const admin = new Client({ connectionString: TEST_DB_URL })
beforeAll(() => admin.connect())
afterAll(() => admin.end())

describe("analyst query guard", () => {
  it("reads, with numerics as strings and dates as written", async () => {
    const r = await runReadOnly(
      "select 12.50::numeric(14,2) as amount, date '2026-11-30' as d, $1::int as n",
      [7]
    )
    expect(r.rows).toEqual([{ amount: "12.50", d: "2026-11-30", n: 7 }])
    expect(r.columns).toEqual(["amount", "d", "n"])
  })

  it.each([
    "insert into bank_holiday (date, name) values ('2030-01-01', 'x')",
    "update project set name = 'x'",
    "delete from hold_back",
    "create table nope (id int)",
    "set role fat",
  ])("refuses to change anything: %s", async (sql) => {
    await expect(runReadOnly(sql)).rejects.toThrow()
  })

  it("runs one statement only, even with no parameters", async () => {
    await expect(
      runReadOnly("select 1; delete from hold_back")
    ).rejects.toThrow(/multiple commands|cannot insert multiple/i)
  })

  it("stops slow queries", { timeout: 30_000 }, async () => {
    await expect(runReadOnly("select pg_sleep(20)")).rejects.toThrow(
      /15 seconds/
    )
  })

  it("caps rows and says so", async () => {
    const r = await runReadOnly("select g from generate_series(1, 250) g")
    expect(r.rows).toHaveLength(100)
    expect(r).toMatchObject({ rowCount: 250, truncated: true })
    expect(r.note).toMatch(/100 of 250/)
  })

  it("explains without running, and refuses EXPLAIN in the text", async () => {
    expect(await explainReadOnly("select * from project")).toMatch(/Scan/)
    await expect(
      explainReadOnly("explain analyze select * from project")
    ).rejects.toThrow(/without EXPLAIN/)
    await expect(
      explainReadOnly("analyze select * from project")
    ).rejects.toThrow()
  })
})

describe("analyst access", () => {
  const relations = async () =>
    (
      await admin.query<{ name: string }>(
        `select table_name as name from information_schema.tables
         where table_schema = 'public'`
      )
    ).rows.map((r) => r.name)

  it("has a decision for every table and view", async () => {
    const decided = new Set<string>([...ALLOWED, ...DENIED_ALL])
    const missing = (await relations()).filter((t) => !decided.has(t))
    expect(missing).toEqual([])
    const both = ALLOWED.filter((t) => DENIED_ALL.includes(t))
    expect(both).toEqual([])
  })

  it.each([...ALLOWED])("can read %s", async (t) => {
    await expect(
      runReadOnly(`select * from "${t}" limit 1`)
    ).resolves.toBeTruthy()
  })

  it.each([...DENIED_ALL])("can't read %s", async (t) => {
    await expect(runReadOnly(`select * from "${t}" limit 1`)).rejects.toThrow(
      /permission denied/
    )
  })

  it("has no allowed view that reads a sensitive table", async () => {
    // Views run with their owner's rights, so follow each one's dependencies.
    const { rows } = await admin.query<{ view: string; dep: string }>(`
      with recursive deps(view, dep) as (
        select view_name, table_name from information_schema.view_table_usage
        where view_schema = 'public'
        union
        select d.view, u.table_name from deps d
        join information_schema.view_table_usage u on u.view_name = d.dep
      )
      select view, dep from deps`)
    const leaks = rows.filter(
      (r) =>
        (ALLOWED as readonly string[]).includes(r.view) &&
        SENSITIVE.includes(r.dep)
    )
    expect(leaks).toEqual([])
  })

  it("matches the checked-in role script", () => {
    const file = readFileSync(
      new URL("../scripts/analyst-role.sql", import.meta.url),
      "utf8"
    )
    expect(file).toBe(analystRoleSql())
  })
})

describe("get_invoicing", () => {
  it("returns what the Invoices page previews, and makes no outside call", async () => {
    const { previewInvoice } = await import("@/lib/invoice-store")
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const now = new Date()
    await seedBase(now)
    const today = londonDate(now)
    const { projectId, entryId } = await addProject({
      code: "99-601",
      name: "Analyst example",
      anchor: today,
      entryStart: new Date(`${addDays(today, -1)}T09:00:00Z`),
    })
    const [entry] = await db
      .select()
      .from(solidtimeTimeEntry)
      .where(eq(solidtimeTimeEntry.id, entryId))
    await db.insert(solidtimeTimeEntry).values({
      ...entry,
      id: randomUUID(),
      start: new Date(`${addDays(today, -1)}T13:00:00Z`),
      end: null,
      durationSeconds: 0,
    })

    const client = new McpClient({ name: "invoicing", version: "1" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const server = createServer({
      userId: "invoicing",
      name: "Invoicing",
      clientId: null,
    })
    await Promise.all([server.connect(a), client.connect(b)])
    const res = await client.callTool({ name: "get_invoicing", arguments: {} })
    await client.close()
    const text = (res.content as { type: string; text: string }[])[0].text
    const data = JSON.parse(text)
    const expected = await previewInvoice(
      projectId,
      new Date(data.projects[0].until)
    )

    expect(data.projects).toHaveLength(1)
    expect(data.projects[0].nextInvoiceDate).toBe(today)
    expect(data.projects[0].preview.lines).toEqual(expected.lines)
    expect(data.projects[0].preview.totalGbp).toBe(expected.totalGbp)
    expect(expected.lines.length).toBeGreaterThan(0)
    expect(data.projects[0].preview.warnings).toEqual(
      expected.warnings.map((w) =>
        w.kind === "timer_running"
          ? {
              ...w,
              timers: w.timers.map(({ name, since }) => ({ name, since })),
            }
          : w
      )
    )
    expect(data.projects[0].preview.warnings).toContainEqual({
      kind: "timer_running",
      timers: [{ name: "Alice Example", since: expect.any(String) }],
      message: expect.stringContaining("Alice Example"),
    })
    expect(fetchSpy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})

describe("get_forecast", () => {
  it("returns how each raised invoice's days were worked out", async () => {
    const now = new Date()
    await seedBase(now)
    const today = londonDate(now)
    const { projectId, entryId } = await addProject({
      code: "99-602",
      name: "Basis example",
      anchor: today,
      entryStart: new Date(`${addDays(today, -4)}T09:00:00Z`),
    })
    await db.insert(settings).values({
      key: "bank_account_roles",
      value: { [randomUUID()]: "operating" },
    })
    const raised = async (number: string, date: string) => {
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
      return invoiceId
    }
    const byLedger = await raised("99-602-I01", addDays(today, -3))
    await raised("99-602-I02", addDays(today, -2))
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
        xeroInvoiceNumber: "99-602-I01",
        totalGbp: "400.00",
      })
      .returning({ id: invoiceRun.id })
    await db.insert(invoiceRunEntry).values({
      runId: run.id,
      timeEntryId: entryId,
      durationSeconds: 8 * 3600,
    })

    const client = new McpClient({ name: "forecast", version: "1" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const server = createServer({
      userId: "forecast",
      name: "Forecast",
      clientId: null,
    })
    await Promise.all([server.connect(a), client.connect(b)])
    const res = await client.callTool({
      name: "get_forecast",
      arguments: { sections: ["invoices"] },
    })
    await client.close()
    const data = JSON.parse(
      (res.content as { type: string; text: string }[])[0].text
    )
    const basis = Object.fromEntries(
      data.invoices.map((i: { invoiceNumber: string; basis: string }) => [
        i.invoiceNumber,
        i.basis,
      ])
    )

    expect(basis["99-602-I01"]).toBe("ledger")
    expect(basis["99-602-I02"]).toBe("dates")
  })
})
