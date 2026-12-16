import "server-only"

import { and, asc, eq, gte, ne } from "drizzle-orm"

import { db } from "@/db"
import { invoiceCronMiss, invoiceRun, project } from "@/db/schema"
import { londonDate } from "@/lib/forecast"
import {
  createInvoice,
  lastCompleteSync,
  previewInvoice,
} from "@/lib/invoice-store"
import { isInvoiceDay } from "@/lib/invoice-schedule"
import { londonMidnight } from "@/lib/solidtime/records"

export type CronOutcome = {
  projectId: string
  code: string | null
  name: string
  outcome: "created" | "skipped" | "failed"
  reason?: string
  invoiceNumber?: string
  /** What the preview warned of, such as a timer left running. */
  warnings?: string[]
}

async function invoiceProject(
  projectId: string,
  until: Date
): Promise<
  Pick<CronOutcome, "outcome" | "reason" | "invoiceNumber" | "warnings">
> {
  // The first create reconciles past invoices, which can change the preview once.
  for (let attempt = 0; attempt < 2; attempt++) {
    const preview = await previewInvoice(projectId, until)
    if (preview.problems.length)
      return {
        outcome: "skipped",
        reason: preview.problems.map((p) => p.message).join(" "),
      }
    const result = await createInvoice(projectId, until, preview.fingerprint, {
      source: "scheduled",
    })
    if (result.ok)
      return {
        outcome: "created",
        invoiceNumber: result.invoiceNumber,
        ...(preview.warnings.length
          ? { warnings: preview.warnings.map((w) => w.message) }
          : {}),
      }
    if (result.reason === "busy")
      return {
        outcome: "skipped",
        reason: "Another invoice was being created.",
      }
    if (result.reason !== "changed" || attempt === 1)
      return { outcome: "failed", reason: result.message }
  }
  return { outcome: "failed", reason: "The invoice kept changing." }
}

/** Keep why a due invoice was not created, or clear it once it is. */
async function recordAttempt(
  projectId: string,
  invoiceDate: string,
  { outcome, reason }: Pick<CronOutcome, "outcome" | "reason">
) {
  if (outcome === "created") {
    await db
      .delete(invoiceCronMiss)
      .where(
        and(
          eq(invoiceCronMiss.projectId, projectId),
          eq(invoiceCronMiss.invoiceDate, invoiceDate)
        )
      )
    return
  }
  const miss = { outcome, reason: reason ?? "No reason given." }
  await db
    .insert(invoiceCronMiss)
    .values({ projectId, invoiceDate, ...miss })
    .onConflictDoUpdate({
      target: [invoiceCronMiss.projectId, invoiceCronMiss.invoiceDate],
      set: { ...miss, attemptedAt: new Date() },
    })
}

/**
 * Create a draft invoice for each active client project whose invoice date is
 * today in London, billing time up to the last complete sync (never past
 * `now`), so no invoice passes time the sync has not brought in; the preview
 * blocks a sync older than today. One project's failure never stops
 * the others, and a project that already has a run today is left alone, so a
 * second call does nothing. Why a due invoice was not created is kept for the
 * Invoices page.
 */
export async function runInvoiceCron(now = new Date()): Promise<{
  date: string
  projects: CronOutcome[]
}> {
  const today = londonDate(now)
  const startOfToday = londonMidnight(today)
  const [projects, todaysRuns, syncedAt] = await Promise.all([
    db
      .select()
      .from(project)
      .where(eq(project.kind, "client"))
      .orderBy(asc(project.code), asc(project.name)),
    db
      .select({ projectId: invoiceRun.projectId })
      .from(invoiceRun)
      // A reconciled run records a past Xero invoice the sync matched, not today's invoice.
      .where(
        and(
          gte(invoiceRun.createdAt, startOfToday),
          ne(invoiceRun.source, "reconciled")
        )
      ),
    lastCompleteSync(),
  ])
  const until = syncedAt && syncedAt < now ? syncedAt : now
  const hasRunToday = new Set(todaysRuns.map((r) => r.projectId))

  const results: CronOutcome[] = []
  for (const p of projects) {
    const about = { projectId: p.id, code: p.code, name: p.name }
    const skipped = (reason: string): CronOutcome => ({
      ...about,
      outcome: "skipped",
      reason,
    })
    if (!p.active) {
      results.push(skipped("The project is not active."))
    } else if (!isInvoiceDay(p, today)) {
      results.push(skipped("Today is not one of its invoice dates."))
    } else if (hasRunToday.has(p.id)) {
      results.push(skipped("An invoice run was already made today."))
    } else {
      const outcome = await invoiceProject(p.id, until).catch(
        (err): Pick<CronOutcome, "outcome" | "reason"> => ({
          outcome: "failed",
          reason: err instanceof Error ? err.message : String(err),
        })
      )
      await recordAttempt(p.id, today, outcome).catch(() => undefined)
      results.push({ ...about, ...outcome })
    }
  }
  return { date: today, projects: results }
}
