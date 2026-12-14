import "server-only"

import { and, desc, eq, inArray, ne, sql } from "drizzle-orm"
import Decimal from "decimal.js"

import { db } from "@/db"
import {
  invoiceCronMiss,
  invoiceRun,
  invoiceRunDeferredEntry,
  project,
  solidtimeMember,
} from "@/db/schema"
import { londonDate } from "@/lib/forecast"
import {
  previewInvoice,
  type InvoicePreview,
  type Warning,
} from "@/lib/invoice-store"
import {
  ROUNDING_DIRECTIONS,
  suggestDirection,
  type RoundingDirection,
} from "@/lib/invoice"
import { nextInvoiceDate } from "@/lib/invoice-schedule"
import {
  roundingBalance,
  type DecisionKind,
  type Outcome,
  type Pattern,
} from "@/lib/reconcile"
import { reconcileReport, type ReconcileRow } from "@/lib/reconcile-store"
import { londonMidnight } from "@/lib/solidtime/records"

const RUN_LIMIT = 50

export type InvoicingProject = {
  projectId: string
  nextInvoiceDate: string | null
  /** The latest invoice date the cron did not create, until a run is made after it. */
  missed: { invoiceDate: string; reason: string } | null
  /** The invoice for the project if created now, without the entry ids. */
  preview: Omit<InvoicePreview, "entries" | "warnings"> & {
    entryCount: number
    warnings: InvoicingWarning[]
  }
  /** What the page's create button signs: the window it previewed. */
  until: string
  /** Days tracked but left unbilled by rounding on past invoices; negative when over-billed. */
  roundingBalanceDays: string
  /** The balance after this invoice, for each way of rounding it. */
  balanceAfterDays: Record<RoundingDirection, string>
  /** The way of rounding that leaves the balance nearest zero. */
  suggested: RoundingDirection
}

export type InvoicingRun = {
  id: string
  createdAt: string
  projectId: string
  projectName: string
  invoiceNumber: string | null
  totalGbp: string
  source: "scheduled" | "manual" | "reconciled"
  status: "pending" | "created" | "failed" | "tagged" | "released"
  /** Why a released run was released: what Xero did to its invoice. */
  releasedBecause: "deleted" | "voided" | null
  error: string | null
  /** Entries still to tag, or for a released run, still carrying its tag. */
  untaggedEntries: number
  /** Timers running when the run was made, whose time it left for the next invoice. */
  runningTimers: { name: string; since: string }[]
}

/** A preview warning, with each running timer's Solidtime ids left out. */
export type InvoicingWarning =
  | Exclude<Warning, { kind: "timer_running" }>
  | {
      kind: "timer_running"
      timers: InvoicingRun["runningTimers"]
      message: string
    }

export type PastInvoice = {
  invoiceId: string
  number: string
  invoiceDate: string
  status: string
  outcome: Outcome
  pattern: Pattern | null
  /** In plain words. */
  reason: string | null
  invoicedDays: string | null
  trackedDays: string | null
  /** The tracked days before rounding. */
  exactDays: string | null
  /** Days left unbilled by this invoice's rounding; null when its time is not in the ledger. */
  roundingDays: string | null
  decision: DecisionKind | null
  recorded: boolean
  /** The number of the run that already holds the entries this invoice matched, so it could not be recorded. */
  heldBy: string | null
}

export type InvoicingPastInvoices = {
  projectId: string
  code: string
  name: string
  /** Days left unbilled by rounding over every invoice in the ledger. */
  roundingBalanceDays: string
  invoices: PastInvoice[]
}

export type InvoicingPage = {
  today: string
  projects: InvoicingProject[]
  runs: InvoicingRun[]
  pastInvoices: InvoicingPastInvoices[]
}

/** The reconcile's internal reason, as a sentence. */
export function reasonText(row: Pick<ReconcileRow, "reason" | "figure">) {
  const reason = row.reason
  if (!reason) return null
  if (reason === "days differ" && row.figure) {
    const invoiced = Number(row.figure.invoiced)
    const tracked = Number(row.figure.tracked)
    return `Invoiced ${invoiced} ${invoiced === 1 ? "day" : "days"} but ${tracked} ${tracked === 1 ? "was" : "were"} tracked.`
  }
  if (reason === "no entries in the window")
    return "No time was tracked between the previous invoice and this one."
  const item = /^item is not a day-rate item: (.+)$/.exec(reason)?.[1]
  if (item) return `Bills ${item}, which is not the project's day-rate item.`
  const status = /^status (.+) bills nothing$/.exec(reason)?.[1]
  if (status) return `Its status is ${status}, so it bills nothing.`
  if (reason === "hosting invoice") return "A hosting or domain invoice."
  if (reason === "no day-rate item or free-text line")
    return "It has no day-rate or free-text line."
  return reason
}

/** Rows whose time the ledger holds, so their rounding counts. */
const inLedger = (r: ReconcileRow) =>
  !r.heldBy && r.outcome !== "flagged" && r.outcome !== "skipped"

const toPastInvoice = (r: ReconcileRow): PastInvoice => ({
  invoiceId: r.invoiceId,
  number: r.number,
  invoiceDate: r.invoiceDate,
  status: r.status,
  outcome: r.outcome,
  pattern: r.pattern,
  reason: reasonText(r),
  invoicedDays: r.figure?.invoiced ?? null,
  trackedDays: r.figure?.tracked ?? null,
  exactDays: r.figure?.exact ?? null,
  roundingDays:
    r.figure && inLedger(r)
      ? new Decimal(r.figure.exact).minus(r.figure.invoiced).toFixed(4)
      : null,
  decision: r.decision,
  recorded: r.recorded,
  heldBy: r.heldBy,
})

/**
 * What the Invoices page shows, from the database only: each active client
 * project's next invoice date and preview up to `now`, the past runs, and every
 * past Xero invoice with how it reconciled. The MCP tool returns the same.
 */
export async function getInvoicing(now = new Date()): Promise<InvoicingPage> {
  const today = londonDate(now)
  const [projects, runs, report] = await Promise.all([
    db
      .select()
      .from(project)
      .where(and(eq(project.kind, "client"), eq(project.active, true)))
      .orderBy(project.code, project.name),
    db
      .select({
        id: invoiceRun.id,
        createdAt: invoiceRun.createdAt,
        projectId: invoiceRun.projectId,
        projectName: project.name,
        invoiceNumber: invoiceRun.xeroInvoiceNumber,
        totalGbp: invoiceRun.totalGbp,
        source: invoiceRun.source,
        status: invoiceRun.status,
        error: invoiceRun.error,
        tagTemplate: project.invoiceTagTemplate,
        untagged: sql<number>`(select count(*)::int from invoice_run_entry e where e.run_id = ${invoiceRun.id} and e.tag_status <> 'tagged')`,
        stillTagged: sql<number>`(select count(*)::int from invoice_run_released_entry x where x.run_id = ${invoiceRun.id} and x.untag)`,
        xeroStatus: sql<
          string | null
        >`(select upper(x.status) from xero_invoice x where x.invoice_id = ${invoiceRun.xeroInvoiceId})`,
      })
      .from(invoiceRun)
      .innerJoin(project, eq(project.id, invoiceRun.projectId))
      .orderBy(desc(invoiceRun.createdAt))
      .limit(RUN_LIMIT),
    reconcileReport(),
  ])

  const [misses, madeRuns] = await Promise.all([
    db
      .select({
        projectId: invoiceCronMiss.projectId,
        invoiceDate: invoiceCronMiss.invoiceDate,
        reason: invoiceCronMiss.reason,
      })
      .from(invoiceCronMiss)
      .orderBy(desc(invoiceCronMiss.invoiceDate)),
    db
      .select({
        projectId: invoiceRun.projectId,
        createdAt: invoiceRun.createdAt,
      })
      .from(invoiceRun)
      .where(
        and(
          ne(invoiceRun.source, "reconciled"),
          inArray(invoiceRun.status, ["pending", "created", "tagged"])
        )
      ),
  ])
  const missedBy = (projectId: string) => {
    const miss = misses.find((m) => m.projectId === projectId)
    if (!miss) return null
    const from = londonMidnight(miss.invoiceDate)
    return madeRuns.some(
      (r) => r.projectId === projectId && r.createdAt >= from
    )
      ? null
      : { invoiceDate: miss.invoiceDate, reason: miss.reason }
  }

  const timers = runs.length
    ? await db
        .select({
          runId: invoiceRunDeferredEntry.runId,
          name: solidtimeMember.name,
          since: invoiceRunDeferredEntry.startedAt,
        })
        .from(invoiceRunDeferredEntry)
        .leftJoin(
          solidtimeMember,
          eq(solidtimeMember.userId, invoiceRunDeferredEntry.userId)
        )
        .where(
          inArray(
            invoiceRunDeferredEntry.runId,
            runs.map((r) => r.id)
          )
        )
        .orderBy(invoiceRunDeferredEntry.startedAt)
    : []

  const balances = new Map(
    report.map((p) => [p.projectId, roundingBalance(p.rows.filter(inLedger))])
  )
  const previews = await Promise.all(
    projects.map(async (p): Promise<InvoicingProject> => {
      const { entries, warnings, ...preview } = await previewInvoice(p.id, now)
      const balance = balances.get(p.id) ?? "0.0000"
      const after = Object.fromEntries(
        ROUNDING_DIRECTIONS.map((d) => [
          d,
          new Decimal(balance)
            .plus(preview.exactDays)
            .minus(preview.roundings.find((r) => r.direction === d)!.totalDays)
            .toFixed(4),
        ])
      ) as Record<RoundingDirection, string>
      return {
        projectId: p.id,
        nextInvoiceDate: nextInvoiceDate(p, today),
        missed: missedBy(p.id),
        preview: {
          ...preview,
          entryCount: entries.length,
          warnings: warnings.map((w) =>
            w.kind === "timer_running"
              ? {
                  ...w,
                  timers: w.timers.map(({ name, since }) => ({ name, since })),
                }
              : w
          ),
        },
        until: now.toISOString(),
        roundingBalanceDays: balance,
        balanceAfterDays: after,
        suggested: suggestDirection(after),
      }
    })
  )

  return {
    today,
    projects: previews,
    runs: runs.map(
      ({
        untagged,
        stillTagged,
        xeroStatus,
        createdAt,
        tagTemplate,
        ...r
      }) => ({
        ...r,
        createdAt: createdAt.toISOString(),
        releasedBecause:
          r.status === "released"
            ? xeroStatus === "VOIDED"
              ? ("voided" as const)
              : ("deleted" as const)
            : null,
        // Only a created draft of a project that tags can be tagged; a reconciled run records an invoice made before the app.
        untaggedEntries:
          r.status === "released"
            ? stillTagged
            : tagTemplate !== "" &&
                r.source !== "reconciled" &&
                (r.status === "created" || r.status === "tagged")
              ? untagged
              : 0,
        runningTimers: timers
          .filter((t) => t.runId === r.id)
          .map((t) => ({
            name: t.name ?? "Someone",
            since: t.since.toISOString(),
          })),
      })
    ),
    pastInvoices: report.map((p) => ({
      projectId: p.projectId,
      code: p.code,
      name: p.name,
      roundingBalanceDays: balances.get(p.projectId) ?? "0.0000",
      invoices: p.rows
        .map(toPastInvoice)
        .sort((a, b) => b.invoiceDate.localeCompare(a.invoiceDate)),
    })),
  }
}
