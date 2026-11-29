import "server-only"

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { revalidatePath } from "next/cache"
import { randomUUID } from "node:crypto"
import { z } from "zod"

import { db } from "@/db"
import { mcpCall } from "@/db/schema"
import { buildAnalysisPack } from "@/lib/analysis-pack"
import { BillClash, contractors, enterBill } from "@/lib/bill-store"
import { getAnalysisPackInput } from "@/lib/analysis-pack-store"
import { getClientMonthGrid, getClientTable } from "@/lib/clients-store"
import { getCorporationTaxPage, getSetAsidesPage } from "@/lib/ct-store"
import { buildForecastPack } from "@/lib/forecast-pack"
import { billCardKind } from "@/lib/forecast-views"
import { getForecastPackInput, getForecastPage } from "@/lib/forecast-store"
import { moneyField } from "@/lib/form"
import { getInvoicing } from "@/lib/invoicing-store"
import { getPeriod } from "@/lib/period-store"
import { getCostsByAccount, getPnlMonthly } from "@/lib/pnl-store"
import { getSettings } from "@/lib/settings-store"
import { getStaffPay } from "@/lib/staff-store"
import { ALLOWED } from "./access"
import {
  FORECAST_FIELDS,
  FORECAST_SECTIONS,
  SETTINGS,
  WRITE_TOOLS,
  isHidden,
  type ToolName,
} from "./coverage"
import { DICTIONARY, INSTRUCTIONS } from "./glossary"
import {
  DEFAULT_ROWS,
  MAX_ROWS,
  QueryError,
  explainReadOnly,
  runReadOnly,
} from "./sql"

export type Caller = { userId: string; name: string; clientId: string | null }

const FIGURES_BYTES = 50_000
const PACK_BYTES = 150_000

class ToolError extends Error {}

/** JSON text for the model, refusing rather than silently truncating when too big. */
function asText(value: unknown, limit: number): string {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  if (text.length > limit)
    throw new ToolError(
      `That's ${Math.round(text.length / 1000)} KB, over the ${limit / 1000} KB limit. Narrow the period or sections, or use run_query to aggregate.`
    )
  return text
}

const period = z
  .enum(["fy", "last-fy", "lifetime"])
  .default("fy")
  .describe(
    "fy = this financial year, last-fy = the previous one, lifetime = everything"
  )

const sqlArgs = {
  sql: z
    .string()
    .min(1)
    .describe("One SQL statement (Postgres 17). Use $1, $2… for params."),
  params: z
    .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .default([])
    .describe("Values for $1, $2…"),
}

/**
 * Tools read, except the few in WRITE_TOOLS: small, fiddly entries a director
 * would otherwise type in by hand. Each call is logged; errors go back to the
 * model as text.
 */
export function createServer(caller: Caller): McpServer {
  const server = new McpServer(
    { name: "fat-controller", version: "1.0.0" },
    { instructions: INSTRUCTIONS }
  )

  const tool = <S extends z.ZodRawShape>(
    name: ToolName,
    description: string,
    inputSchema: S,
    handler: (
      args: z.infer<z.ZodObject<S>>
    ) => Promise<{ text: string; rows?: number }>
  ) =>
    server.registerTool(
      name,
      {
        description,
        inputSchema,
        annotations: (WRITE_TOOLS as readonly string[]).includes(name)
          ? {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: true,
            }
          : { readOnlyHint: true },
      },
      (async (args: z.infer<z.ZodObject<S>>) => {
        const started = Date.now()
        let rows: number | undefined
        let error: string | undefined
        try {
          const out = await handler(args)
          rows = out.rows
          return { content: [{ type: "text", text: out.text }] }
        } catch (e) {
          error =
            e instanceof ToolError || e instanceof QueryError
              ? e.message
              : "Something went wrong running that tool."
          if (!(e instanceof ToolError || e instanceof QueryError))
            console.error(`mcp tool ${name} failed`, e)
          return { content: [{ type: "text", text: error }], isError: true }
        } finally {
          await db
            .insert(mcpCall)
            .values({
              id: randomUUID(),
              userId: caller.userId,
              clientId: caller.clientId,
              tool: name,
              arguments: args as Record<string, unknown>,
              durationMs: Date.now() - started,
              rows: rows ?? null,
              error: error ?? null,
            })
            .catch((e: unknown) => console.error("mcp_call log failed", e))
        }
      }) as never
    )

  const json = (value: unknown, limit = FIGURES_BYTES) => ({
    text: asText(value, limit),
  })

  // ---------------------------------------------------------------- explore

  tool(
    "data_dictionary",
    "What the data means: directors, the operating account and tax reserve, set-asides, the reserve loan, buffer, hold-backs, payout day, and which table or view holds what. Read this first.",
    {},
    async () => ({ text: DICTIONARY })
  )

  tool(
    "describe_schema",
    "Tables and views you can query, with their columns and types. Pass a filter (part of a table name) to narrow it.",
    {
      filter: z
        .string()
        .optional()
        .describe("Part of a table or view name, e.g. 'xero_' or 'pnl'"),
    },
    async ({ filter }) => {
      const r = await runReadOnly(
        `select c.table_name, t.table_type, c.column_name, c.data_type
         from information_schema.columns c
         join information_schema.tables t
           on t.table_schema = c.table_schema and t.table_name = c.table_name
         where c.table_schema = 'public'
           and c.table_name = any($1::text[])
           and ($2::text is null or c.table_name ilike '%' || $2 || '%')
         order by c.table_name, c.ordinal_position`,
        [ALLOWED as unknown as string[], filter ?? null],
        { maxRows: MAX_ROWS }
      )
      const tables = new Map<string, { type: string; columns: string[] }>()
      for (const row of r.rows) {
        const name = String(row.table_name)
        const entry = tables.get(name) ?? {
          type: row.table_type === "VIEW" ? "view" : "table",
          columns: [],
        }
        entry.columns.push(`${row.column_name} ${row.data_type}`)
        tables.set(name, entry)
      }
      return json(Object.fromEntries(tables), PACK_BYTES)
    }
  )

  tool(
    "run_query",
    `Run one read-only SQL statement and get rows back as JSON. This is how to answer anything the get_* tools don't cover. Results are capped at ${DEFAULT_ROWS} rows by default (maxRows up to ${MAX_ROWS}) and about 50 KB, so aggregate in SQL (group by, sum, count) rather than pulling raw rows. Queries time out after 15 seconds. Money columns come back as strings: cast to numeric to add them up.`,
    {
      ...sqlArgs,
      maxRows: z.number().int().min(1).max(MAX_ROWS).default(DEFAULT_ROWS),
    },
    async ({ sql, params, maxRows }) => {
      const r = await runReadOnly(sql, params, { maxRows })
      return { text: JSON.stringify(r), rows: r.rowCount }
    }
  )

  tool(
    "explain_query",
    "Show Postgres's plan for a query without running it, to check a big query will be cheap. Pass the query itself, without EXPLAIN.",
    sqlArgs,
    async ({ sql, params }) => ({ text: await explainReadOnly(sql, params) })
  )

  tool(
    "sample_table",
    "The first rows of a table or view, to see real values and shapes quickly.",
    {
      table: z.enum(ALLOWED as unknown as [string, ...string[]]),
      limit: z.number().int().min(1).max(50).default(5),
    },
    async ({ table, limit }) => {
      const r = await runReadOnly(
        `select * from "${table}" limit $1`,
        [limit],
        {
          maxRows: limit,
        }
      )
      return { text: JSON.stringify(r), rows: r.rowCount }
    }
  )

  // ---------------------------------------------------------------- the app's figures

  tool(
    "get_balances",
    "Today's balances from the last Xero sync: the operating (current) account, the tax reserve, and how much is borrowed from the reserve and not paid back.",
    {},
    async () => {
      const page = await getForecastPage()
      return json({
        currentAccount: page.xeroClosing,
        taxReserve: page.taxReserveBalance,
        borrowedFromReserve: page.reserveOwed,
        manualBalanceToday: page.manualBalance,
        lastXeroSync: page.lastXeroSync,
      })
    }
  )

  tool(
    "get_pnl",
    "The monthly P&L exactly as the dashboard shows it: sales, people costs, other costs, profit, margin, CT set-aside and 3-month averages, plus costs by account for the period.",
    { period },
    async ({ period: key }) => {
      const p = await getPeriod(key)
      const [months, costs] = await Promise.all([
        getPnlMonthly(),
        getCostsByAccount(p.from, p.to),
      ])
      return json({
        period: { key: p.key, title: p.title, from: p.from, to: p.to },
        months: months
          .filter((m) => m.month >= p.from && m.month <= p.to)
          .map(({ asOf: _asOf, ...m }) => m),
        costsByAccount: costs,
      })
    }
  )

  tool(
    "get_clients",
    "Revenue by client for a period, with the same span a year earlier, and each client's revenue by month.",
    { period },
    async ({ period: key }) => {
      const p = await getPeriod(key)
      const [table, grid] = await Promise.all([
        getClientTable(p),
        getClientMonthGrid(p),
      ])
      return json({
        period: { key: p.key, from: p.from, to: p.to },
        clients: table,
        byMonth: grid,
      })
    }
  )

  tool(
    "get_aged_debtors",
    "Who owes money on sales invoices, and how overdue it is.",
    {},
    async () => {
      const r = await runReadOnly("select * from v_aged_debtors", [], {
        maxRows: MAX_ROWS,
      })
      return { text: JSON.stringify(r), rows: r.rowCount }
    }
  )

  tool(
    "get_staff_pay",
    "Staff and contractor pay by month for a period, as on the Staff page.",
    { period },
    async ({ period: key }) => json(await getStaffPay(await getPeriod(key)))
  )

  tool(
    "get_take_home",
    "Each director's salary and dividends by month, and year to date.",
    {},
    async () => {
      const [monthly, ytd] = await Promise.all([
        runReadOnly(
          "select * from v_take_home_monthly order by month, director",
          [],
          { maxRows: MAX_ROWS }
        ),
        runReadOnly("select * from v_take_home_ytd", [], { maxRows: MAX_ROWS }),
      ])
      return json({ monthly: monthly.rows, yearToDate: ytd.rows })
    }
  )

  tool(
    "get_forecast",
    `The cash and take-home forecast, as on the Forecast page. Choose sections: months (money in and out, take-home each, hold-backs, buffer, reserve repayments, shortfalls), timeline (day-by-day balance and events; use from/to), invoices (every invoice, raised and forecast, with days and contractor cost; basis says whether a raised invoice's days come from the time entries the ledger recorded or from dates), expected_money (invoices expected to land), bills (contractor bills, expected pay dates, and payments not yet matched to a bill), running_costs, accuracy (forecast vs actual per invoice), reserve_loan (withdrawals from the tax reserve, corrections, planned repayments, and set-asides owed on landed money against what has moved), history (earlier months from the bank, and client payments), warnings. Defaults to months and warnings.`,
    {
      sections: z
        .array(z.enum(FORECAST_SECTIONS))
        .default(["months", "warnings"]),
      from: z.iso.date().optional().describe("Timeline start, YYYY-MM-DD"),
      to: z.iso.date().optional().describe("Timeline end, YYYY-MM-DD"),
    },
    async ({ sections, from, to }) => {
      const page = await getForecastPage()
      const r = page.result
      if (!r) throw new ToolError("The forecast isn't set up yet.")
      if (r.blocked)
        throw new ToolError(
          `The forecast can't run: set a default pay rate for ${r.missingDefaultRate.join(", ")}.`
        )
      const want = new Set<string>(sections)
      // Every field the forecast produces, by the section coverage.ts gives it.
      const out: Record<string, unknown> = {}
      for (const [field, section] of Object.entries(FORECAST_FIELDS))
        if (section === "always" || want.has(section))
          out[field] = r[field as keyof typeof FORECAST_FIELDS]
      if (want.has("timeline"))
        out.timeline = r.timeline.filter(
          (e) => (!from || e.date >= from) && (!to || e.date <= to)
        )
      // The page's own extras, by the same sections.
      if (want.has("warnings")) out.warnings = page.warnings
      if (want.has("accuracy")) out.accuracy = page.accuracy
      if (want.has("bills")) {
        // The card label the Bills tab shows, beside the engine's source.
        out.bills = r.bills.map((b) => ({
          ...b,
          card: billCardKind(r.today, b),
        }))
        out.unlinkedPayments = page.unlinkedPayments
      }
      if (want.has("reserve_loan"))
        out.reserveRepaymentsByMonth = r.months.map((m) => ({
          month: m.month,
          payoutDate: m.payoutDate,
          owedBefore: m.reserveOwedBefore,
          repaying: m.reserveRepaid,
          owedAfter: m.reserveOwedAfter,
          directorChose: m.reserveRepayChosen,
        }))
      return json(out, PACK_BYTES)
    }
  )

  tool(
    "get_corporation_tax",
    "Each financial year's Corporation Tax estimate with its working, whether it's paid, and the estimate, tax reserve and set-aside rule compared (including what's borrowed from the reserve).",
    {},
    async () => {
      const ct = await getCorporationTaxPage()
      if (!ct)
        throw new ToolError(
          "The forecast isn't set up, so CT can't be worked out yet."
        )
      return json(ct, PACK_BYTES)
    }
  )

  tool(
    "get_set_asides",
    "The set-aside owed on each paid invoice, as on the Set-asides page.",
    {},
    async () => {
      const page = await getSetAsidesPage()
      if (!page) throw new ToolError("The forecast isn't set up yet.")
      return json(page, PACK_BYTES)
    }
  )

  tool(
    "get_settings",
    "The app's settings that shape the figures: financial year start, set-aside rate, buffer, bank account roles, VAT, CT years paid and so on.",
    {},
    async () => {
      const s = await getSettings()
      return json(
        Object.fromEntries(
          Object.entries(SETTINGS)
            .filter(([, shown]) => !isHidden(shown))
            .map(([k]) => [k, s[k as keyof typeof s]])
        )
      )
    }
  )

  tool(
    "sync_status",
    "When each Xero and Solidtime resource last synced, and recent errors. Use it to say how fresh the numbers are.",
    {},
    async () => {
      const [cursors, runs] = await Promise.all([
        runReadOnly("select * from sync_cursor order by resource", [], {
          maxRows: MAX_ROWS,
        }),
        runReadOnly(
          "select trigger, resource, started_at, finished_at, rows_changed, error from sync_run order by started_at desc limit 20",
          []
        ),
      ])
      return json({ cursors: cursors.rows, recentRuns: runs.rows })
    }
  )

  // ---------------------------------------------------------------- whole-picture packs

  tool(
    "get_analysis_pack",
    "The Markdown finance analysis pack for a period: P&L, clients, costs and staff in one document. Large: use it for a full review, not a single figure.",
    {
      period,
      includeLines: z
        .boolean()
        .default(false)
        .describe("Include every ledger line (much bigger)"),
    },
    async ({ period: key, includeLines }) => ({
      text: asText(
        buildAnalysisPack(
          await getAnalysisPackInput(await getPeriod(key), includeLines)
        ),
        PACK_BYTES
      ),
    })
  )

  tool(
    "get_forecast_pack",
    "The Markdown forecast pack: settings, projects, people, and the full forecast in one document.",
    {},
    async () => {
      const input = await getForecastPackInput()
      if (!input) throw new ToolError("The forecast isn't set up yet.")
      return { text: asText(buildForecastPack(input), PACK_BYTES) }
    }
  )

  tool(
    "get_invoicing",
    "What the Invoices page shows: each active client project's next invoice date and invoice preview (lines, days, totals, the Solidtime total and the difference, number, due date, warnings such as a timer left running, and what blocks it), the past invoice runs with any running timers they left for the next invoice, and every past Xero invoice under a project code with how it reconciled (matched, skipped, flagged or resolved, invoiced days against tracked days). Read-only: invoices are created as drafts by the daily cron or by a director.",
    {},
    async () => json(await getInvoicing(), PACK_BYTES)
  )

  // ---------------------------------------------------------------- write

  tool(
    "enter_bill",
    "Enter a contractor's real bill on its forecast bill, as editing its card on the Bills tab does. Find the bill in get_forecast (sections: bills) and pass its personId and issuedOn as they are there; the period comes from the forecast bill. Give the real bill's total, and the date on it if that's different. The entered bill replaces the forecast one for its period. Works on an unpaid bill, forecast or already entered; check the figures with the director before calling.",
    {
      personId: z.uuid().describe("The bill's personId, from get_forecast"),
      issuedOn: z.iso
        .date()
        .describe("The bill's issuedOn, from get_forecast, YYYY-MM-DD"),
      amountGbp: moneyField.describe(
        "The real bill's total in GBP, such as 4250.00"
      ),
      billDate: z.iso
        .date()
        .optional()
        .describe("The date on the real bill, if it differs from issuedOn"),
    },
    async ({ personId, issuedOn, amountGbp, billDate }) => {
      const r = (await getForecastPage()).result
      if (!r || r.blocked)
        throw new ToolError("The forecast isn't running, so there's no bill.")
      const bill = r.bills.find(
        (b) => b.personId === personId && b.issuedOn === issuedOn
      )
      if (!bill)
        throw new ToolError(
          'No bill for that person issued that day. Use get_forecast with sections ["bills"] to find it.'
        )
      if (bill.status !== "unpaid")
        throw new ToolError(
          "That bill is already paid. Change it on the dashboard."
        )
      try {
        await enterBill({
          id: bill.id,
          personId,
          issuedOn: billDate ?? issuedOn,
          periodStart: bill.periodStart,
          periodEnd: bill.periodEnd,
          amountGbp,
        })
      } catch (e) {
        if (e instanceof BillClash) throw new ToolError(e.message)
        throw e
      }
      revalidatePath("/forecast")
      return json({
        entered: {
          person: bill.personName,
          issuedOn: billDate ?? issuedOn,
          periodStart: bill.periodStart,
          periodEnd: bill.periodEnd,
          amountGbp,
        },
        was: { card: billCardKind(r.today, bill), amountGbp: bill.amount },
      })
    }
  )

  tool(
    "add_bill",
    "Add a contractor bill that has no forecast bill, as Add another bill on the Bills tab does. Give the contractor's name (as in get_forecast's contractors), the date on the bill, the period of work it covers, and its total. Any forecast bill whose period overlaps is replaced by this one, so for a bill the forecast already shows, use enter_bill instead. Check the figures with the director before calling.",
    {
      person: z
        .string()
        .min(1)
        .describe("The contractor's name, as in get_forecast's contractors"),
      issuedOn: z.iso.date().describe("The date on the bill, YYYY-MM-DD"),
      periodStart: z.iso
        .date()
        .describe("First day of work the bill covers, YYYY-MM-DD"),
      periodEnd: z.iso
        .date()
        .describe("Last day of work the bill covers, YYYY-MM-DD"),
      amountGbp: moneyField.describe(
        "The bill's total in GBP, such as 4250.00"
      ),
    },
    async ({ person: name, issuedOn, periodStart, periodEnd, amountGbp }) => {
      if (periodStart > periodEnd)
        throw new ToolError("The period can't end before it starts.")
      const all = await contractors()
      const match = all.filter(
        (p) => p.name.trim().toLowerCase() === name.trim().toLowerCase()
      )
      if (match.length !== 1)
        throw new ToolError(
          `No single contractor called "${name}". Contractors: ${all
            .map((p) => p.name)
            .sort()
            .join(", ")}.`
        )
      const [who] = match
      const r = (await getForecastPage()).result
      const overlapping =
        r && !r.blocked
          ? r.bills.filter(
              (b) =>
                b.personId === who.id &&
                b.periodStart <= periodEnd &&
                b.periodEnd >= periodStart
            )
          : []
      try {
        await enterBill({
          id: null,
          personId: who.id,
          issuedOn,
          periodStart,
          periodEnd,
          amountGbp,
        })
      } catch (e) {
        if (e instanceof BillClash) throw new ToolError(e.message)
        throw e
      }
      revalidatePath("/forecast")
      return json({
        added: {
          person: who.name,
          issuedOn,
          periodStart,
          periodEnd,
          amountGbp,
        },
        // Forecast bills this one now replaces, and entered ones it overlaps.
        overlapping: overlapping.map((b) => ({
          issuedOn: b.issuedOn,
          periodStart: b.periodStart,
          periodEnd: b.periodEnd,
          amountGbp: b.amount,
          card: billCardKind(r && !r.blocked ? r.today : "", b),
        })),
      })
    }
  )

  // ---------------------------------------------------------------- prompts

  const prompt = (name: string, description: string, text: string) =>
    server.registerPrompt(name, { description }, () => ({
      messages: [{ role: "user", content: { type: "text", text } }],
    }))

  prompt(
    "month-so-far",
    "How this month is going",
    "How is this month looking? Compare the P&L so far with the last few months, check cash and balances, the forecast take-home, and anything unusual. Say how fresh the data is."
  )
  prompt(
    "dividend-check",
    "Can we take a dividend?",
    "Can we take a dividend now, and how much? Work from cash after the buffer, any hold-back, what's borrowed from the tax reserve, and the Corporation Tax position. Show the working."
  )
  prompt(
    "ct-check",
    "Corporation Tax position",
    "Check our Corporation Tax position: the estimate for each unpaid year, what's in the reserve, what's borrowed from it, the gap, and when it's due."
  )
  prompt(
    "client-concentration",
    "Client concentration and debt",
    "How concentrated is our revenue by client this financial year and how is it trending? Include aged debt and anyone paying slowly."
  )
  prompt(
    "forecast-review",
    "Forecast review",
    "Review the next three months of the forecast: take-home each month, any shortfalls, risks, and how accurate the forecast has been lately."
  )

  return server
}
