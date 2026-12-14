import "server-only"

import { createHash, randomUUID } from "node:crypto"

import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  max,
  sql,
} from "drizzle-orm"
import Decimal from "decimal.js"
import { z } from "zod"

import { db } from "@/db"
import {
  invoiceRun,
  invoiceRunEntry,
  project,
  projectSolidtime,
  solidtimeMember,
  solidtimeProject,
  solidtimeTimeEntry,
  syncCursor,
  syncRun,
  vForecastSalesInvoice,
  xeroConnection,
  xeroInvoice,
  xeroItem,
} from "@/db/schema"
import { addDays, londonDate } from "@/lib/forecast"
import {
  dueDate as dueDateOf,
  groupSeconds,
  hoursOf,
  nextInvoiceNumber,
  numberPrefix,
  numberTaken,
  priceLines,
  renderTagName,
  solidtimeTotalOf,
  TagTemplateError,
  difference,
} from "@/lib/invoice"
import { getSettings } from "@/lib/settings-store"
import { londonMidnight } from "@/lib/solidtime/records"
import { withInvoiceLease } from "@/lib/invoice-lease"
import { retagRunLocked, type RetagResult } from "@/lib/solidtime/tags"
import {
  getItem,
  isRejection,
  listInvoicesByNumberPrefix,
  listInvoicesByReference,
  postDraftInvoice,
} from "@/lib/xero/invoices"

const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP })

const WRITE_SCOPE = "accounting.invoices"
const MS = 1

export type ProblemKind =
  | "no_xero_connection"
  | "missing_write_scope"
  | "project_inactive"
  | "project_internal"
  | "missing_code"
  | "missing_contact"
  | "missing_rate"
  | "missing_item"
  | "item_not_in_xero"
  | "item_not_sold"
  | "item_price_differs"
  | "timer_running"
  | "no_entries"
  | "sync_stale"
  | "invalid_tag_template"

export type Problem = { kind: ProblemKind; message: string }

export type Warning = {
  kind: "logged_late"
  count: number
  hours: string
  message: string
}

export type PreviewLine = {
  description: string
  seconds: number
  days: string
  unitPriceGbp: string
  totalGbp: string
}

export type InvoicePreview = {
  projectId: string
  projectName: string
  code: string | null
  contactId: string | null
  itemCode: string | null
  /** The window (cutoff, until], as ISO instants. */
  window: { from: string; to: string }
  invoiceDate: string
  dueDate: string
  invoiceNumber: string | null
  lines: PreviewLine[]
  totalDays: string
  totalGbp: string
  solidtimeTotalGbp: string | null
  differenceGbp: string | null
  entries: { id: string; seconds: number }[]
  warnings: Warning[]
  problems: Problem[]
  fingerprint: string
}

const rawRateSchema = z.looseObject({ billable_rate: z.number().nullish() })

const isLive = (status: string) => status !== "DELETED" && status !== "VOIDED"

/** The instant just before the next London day starts. */
const endOfLondonDay = (date: string) =>
  new Date(londonMidnight(addDays(date, 1)).getTime() - MS)

/** Xero invoices the ledger holds, by id (or by number while a run is pending): their run's exact cutoff counts, not the end of their day. */
const notInLedger = sql`not exists (select 1 from invoice_run r where r.xero_invoice_id = ${vForecastSalesInvoice.invoiceId} or (r.xero_invoice_id is null and upper(r.xero_invoice_number) = upper(${vForecastSalesInvoice.invoiceNumber})))`

const notBilled = sql`not exists (select 1 from invoice_run_entry e where e.time_entry_id = ${solidtimeTimeEntry.id})`

/** The numbers the ledger holds for the project, which stay taken even if Xero later deletes the invoice. */
const ledgerNumbers = (projectId: string) =>
  db
    .select({
      number: invoiceRun.xeroInvoiceNumber,
      status: invoiceRun.status,
    })
    .from(invoiceRun)
    .where(
      and(
        eq(invoiceRun.projectId, projectId),
        isNotNull(invoiceRun.xeroInvoiceNumber),
        inArray(invoiceRun.status, ["pending", "created", "tagged"])
      )
    )

/** The newest finish of the syncs a preview depends on: Xero invoices and Solidtime time. */
async function lastCompleteSync(): Promise<Date | null> {
  const [[invoices], [solidtime]] = await Promise.all([
    db
      .select({ at: syncCursor.lastCompletedAt })
      .from(syncCursor)
      .where(eq(syncCursor.resource, "invoices")),
    db
      .select({ at: syncRun.finishedAt })
      .from(syncRun)
      .where(
        and(
          eq(syncRun.resource, "solidtime"),
          isNotNull(syncRun.finishedAt),
          isNull(syncRun.error)
        )
      )
      .orderBy(desc(syncRun.finishedAt))
      .limit(1),
  ])
  if (!invoices?.at || !solidtime?.at) return null
  return invoices.at < solidtime.at ? invoices.at : solidtime.at
}

/**
 * What an invoice for the project would hold if it were created now, billing
 * every finished, unbilled entry in `(cutoff, until]`. Reads the database only:
 * it never calls Xero or Solidtime.
 */
export async function previewInvoice(
  projectId: string,
  until: Date
): Promise<InvoicePreview> {
  const [proj] = await db
    .select()
    .from(project)
    .where(eq(project.id, projectId))
  if (!proj) throw new Error(`No project ${projectId}`)

  const today = londonDate(new Date())
  const settings = await getSettings()
  const code = proj.code
  const prefix = code ? numberPrefix(code) : null
  const solidtimeIds = (
    await db
      .select({ id: projectSolidtime.solidtimeProjectId })
      .from(projectSolidtime)
      .where(eq(projectSolidtime.projectId, projectId))
  ).map((m) => m.id)

  const [
    [connection],
    [item],
    [lastRun],
    [lastInvoice],
    xeroNumbers,
    runNumbers,
    syncedAt,
  ] = await Promise.all([
    db
      .select({ scopes: xeroConnection.scopes })
      .from(xeroConnection)
      .where(eq(xeroConnection.id, "xero")),
    proj.xeroItemCode
      ? db.select().from(xeroItem).where(eq(xeroItem.code, proj.xeroItemCode))
      : Promise.resolve([]),
    db
      .select({ at: max(invoiceRun.cutoffAt) })
      .from(invoiceRun)
      .where(
        and(
          eq(invoiceRun.projectId, projectId),
          inArray(invoiceRun.status, ["created", "tagged"])
        )
      ),
    prefix
      ? db
          .select({ date: max(vForecastSalesInvoice.invoiceDate) })
          .from(vForecastSalesInvoice)
          .where(
            and(
              sql`starts_with(${vForecastSalesInvoice.invoiceNumber}, ${prefix})`,
              notInLedger
            )
          )
      : Promise.resolve([{ date: null }]),
    prefix
      ? db
          .select({
            number: xeroInvoice.invoiceNumber,
            status: xeroInvoice.status,
          })
          .from(xeroInvoice)
          .where(
            and(
              eq(xeroInvoice.type, "ACCREC"),
              sql`starts_with(upper(${xeroInvoice.invoiceNumber}), ${prefix.toUpperCase()})`
            )
          )
      : Promise.resolve([]),
    ledgerNumbers(projectId),
    lastCompleteSync(),
  ])

  const fromRun = lastRun?.at ?? null
  const fromInvoice = lastInvoice?.date
    ? endOfLondonDay(lastInvoice.date)
    : null
  const startDate = settings.forecast_start_date
  const previous =
    fromRun || fromInvoice
      ? new Date(Math.max(fromRun?.getTime() ?? 0, fromInvoice?.getTime() ?? 0))
      : null
  const cutoff =
    previous ??
    (startDate
      ? new Date(londonMidnight(startDate).getTime() - MS)
      : new Date(0))

  const inWindow = and(
    inArray(solidtimeTimeEntry.projectId, solidtimeIds),
    gt(solidtimeTimeEntry.start, cutoff),
    lte(solidtimeTimeEntry.start, until)
  )
  const [entryRows, running, late, members, stProjects] = solidtimeIds.length
    ? await Promise.all([
        db
          .select({
            id: solidtimeTimeEntry.id,
            userId: solidtimeTimeEntry.userId,
            projectId: solidtimeTimeEntry.projectId,
            seconds: solidtimeTimeEntry.durationSeconds,
            start: solidtimeTimeEntry.start,
          })
          .from(solidtimeTimeEntry)
          .where(
            and(
              inWindow,
              isNotNull(solidtimeTimeEntry.end),
              gt(solidtimeTimeEntry.durationSeconds, 0),
              notBilled
            )
          )
          .orderBy(solidtimeTimeEntry.id),
        db
          .select({ id: solidtimeTimeEntry.id })
          .from(solidtimeTimeEntry)
          .where(and(inWindow, isNull(solidtimeTimeEntry.end))),
        db
          .select({
            count: sql<number>`count(*)::int`,
            seconds: sql<number>`coalesce(sum(${solidtimeTimeEntry.durationSeconds}), 0)::int`,
          })
          .from(solidtimeTimeEntry)
          .where(
            and(
              inArray(solidtimeTimeEntry.projectId, solidtimeIds),
              lte(solidtimeTimeEntry.start, cutoff),
              startDate
                ? gte(solidtimeTimeEntry.start, londonMidnight(startDate))
                : undefined,
              isNotNull(solidtimeTimeEntry.end),
              gt(solidtimeTimeEntry.durationSeconds, 0),
              notBilled
            )
          ),
        db
          .select({
            userId: solidtimeMember.userId,
            name: solidtimeMember.name,
          })
          .from(solidtimeMember),
        db
          .select({ id: solidtimeProject.id, raw: solidtimeProject.raw })
          .from(solidtimeProject)
          .where(inArray(solidtimeProject.id, solidtimeIds)),
      ])
    : [[], [], [{ count: 0, seconds: 0 }], [], []]

  // A first invoice's window opens just before its earliest entry, so its tag starts on that day.
  const earliest = entryRows.reduce<Date | null>(
    (min, e) => (min && min <= e.start ? min : e.start),
    null
  )
  const windowFrom =
    previous ?? (earliest ? new Date(earliest.getTime() - MS) : cutoff)

  const existing = [...xeroNumbers, ...runNumbers]

  const problems: Problem[] = []
  const problem = (kind: ProblemKind, message: string) =>
    problems.push({ kind, message })

  if (!connection) problem("no_xero_connection", "Xero is not connected.")
  else if (!connection.scopes.split(/\s+/).includes(WRITE_SCOPE))
    problem(
      "missing_write_scope",
      "The Xero connection cannot create invoices. Reconnect Xero in Settings."
    )
  if (!proj.active) problem("project_inactive", "The project is not active.")
  if (proj.kind === "internal")
    problem("project_internal", "An internal project is never invoiced.")
  if (!proj.code) problem("missing_code", "The project has no invoice code.")
  if (!proj.xeroContactId)
    problem("missing_contact", "The project has no Xero contact.")
  if (!proj.chargeRateGbp)
    problem("missing_rate", "The project has no charge rate.")
  if (!proj.xeroItemCode)
    problem("missing_item", "The project has no Xero item.")
  else if (!item)
    problem(
      "item_not_in_xero",
      `Item ${proj.xeroItemCode} is not in the synced Xero items.`
    )
  else if (!item.isSold)
    problem("item_not_sold", `Item ${item.code} is not a sold item in Xero.`)
  else if (
    proj.chargeRateGbp &&
    (item.salesUnitPrice === null ||
      !new D(item.salesUnitPrice).eq(proj.chargeRateGbp))
  )
    problem(
      "item_price_differs",
      `Item ${item.code} is priced differently from the project's charge rate.`
    )
  if (running.length)
    problem(
      "timer_running",
      `${running.length} timer${running.length === 1 ? " is" : "s are"} still running on this project.`
    )
  if (entryRows.length === 0)
    problem("no_entries", "There is no unbilled time in this window.")
  if (!syncedAt || londonDate(syncedAt) < today)
    problem("sync_stale", "Xero and Solidtime have not both synced today.")

  const invoiceNumber = code ? nextInvoiceNumber(code, existing) : null
  if (invoiceNumber)
    try {
      renderTagName(proj.invoiceTagTemplate, {
        start: londonDate(new Date(windowFrom.getTime() + MS)),
        end: londonDate(until),
        number: invoiceNumber,
      })
    } catch (err) {
      if (!(err instanceof TagTemplateError)) throw err
      problem("invalid_tag_template", err.message)
    }

  const split = proj.invoiceLineSplit
  const names = new Map(members.map((m) => [m.userId, m.name]))
  const priced = priceLines(
    groupSeconds(
      entryRows.map((e) => ({ userId: e.userId, seconds: e.seconds })),
      split
    ),
    {
      hoursPerDay: settings.hours_per_day,
      rounding: settings.invoice_day_rounding,
      chargeRateGbp: proj.chargeRateGbp ?? 0,
      maxDays: proj.maxDaysPerInvoice,
    }
  )

  const secondsByProject = new Map<string, number>()
  for (const e of entryRows)
    secondsByProject.set(
      e.projectId!,
      (secondsByProject.get(e.projectId!) ?? 0) + e.seconds
    )
  const solidtimeTotalGbp = solidtimeTotalOf(
    [...secondsByProject].map(([id, seconds]) => ({
      seconds,
      hourlyRatePence:
        rawRateSchema.safeParse(stProjects.find((p) => p.id === id)?.raw).data
          ?.billable_rate ?? null,
    }))
  )

  const body = {
    projectId,
    projectName: proj.name,
    code,
    contactId: proj.xeroContactId,
    itemCode: proj.xeroItemCode,
    window: { from: windowFrom.toISOString(), to: until.toISOString() },
    invoiceDate: today,
    dueDate: dueDateOf(today, proj.paymentTermsDays),
    invoiceNumber,
    lines: priced.lines.map((l) => ({
      description: split === "member" ? (names.get(l.key) ?? l.key) : proj.name,
      seconds: l.seconds,
      days: l.days,
      unitPriceGbp: l.unitPriceGbp,
      totalGbp: l.totalGbp,
    })),
    totalDays: priced.totalDays,
    totalGbp: priced.totalGbp,
    solidtimeTotalGbp,
    differenceGbp:
      solidtimeTotalGbp === null
        ? null
        : difference(priced.totalGbp, solidtimeTotalGbp),
    entries: entryRows.map((e) => ({ id: e.id, seconds: e.seconds })),
    warnings:
      late[0].count > 0
        ? [
            {
              kind: "logged_late" as const,
              count: late[0].count,
              hours: hoursOf(late[0].seconds),
              message: `${late[0].count} ${late[0].count === 1 ? "entry" : "entries"} (${hoursOf(late[0].seconds)} hours) logged after an invoice passed ${late[0].count === 1 ? "it is" : "them are"} not on any invoice.`,
            },
          ]
        : [],
    problems,
  }
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(body))
    .digest("hex")
  return { ...body, fingerprint }
}

export type Actor =
  { source: "manual"; userId: string } | { source: "scheduled" }

export type RefusalReason =
  | "busy"
  | "changed"
  | "blocked"
  | "number_changed"
  | "number_taken"
  | "item_changed"
  | "rejected"
  | "interrupted"

export type CreateResult =
  | {
      ok: true
      runId: string
      invoiceNumber: string
      status: "created" | "tagged"
      tagging: RetagResult
    }
  | { ok: false; reason: RefusalReason; message: string; runId?: string }

const refuse = (
  reason: RefusalReason,
  message: string,
  runId?: string
): CreateResult => ({ ok: false, reason, message, runId })

async function markFailed(runId: string, error: string) {
  await db.transaction(async (tx) => {
    await tx
      .update(invoiceRun)
      .set({ status: "failed", error, xeroInvoiceNumber: null })
      .where(eq(invoiceRun.id, runId))
    await tx.delete(invoiceRunEntry).where(eq(invoiceRunEntry.runId, runId))
  })
}

async function markCreated(runId: string, xeroId: string, number: string) {
  await db
    .update(invoiceRun)
    .set({
      status: "created",
      xeroInvoiceId: xeroId,
      xeroInvoiceNumber: number,
      error: null,
    })
    .where(eq(invoiceRun.id, runId))
}

/** A pending run's invoice exists in Xero or it doesn't: look it up by the run id it was sent as, and tag a found one's entries. */
async function settlePendingRuns() {
  const pending = await db
    .select({ id: invoiceRun.id, number: invoiceRun.xeroInvoiceNumber })
    .from(invoiceRun)
    .where(eq(invoiceRun.status, "pending"))
  for (const run of pending) {
    const live = (await listInvoicesByReference(run.id)).find((i) =>
      isLive(i.status)
    )
    if (live) {
      await markCreated(run.id, live.id, live.number ?? run.number!)
      await retagRunLocked(run.id).catch(() => undefined)
    } else
      await markFailed(
        run.id,
        "Left pending, and no invoice with this reference exists in Xero."
      )
  }
}

async function createLocked(
  projectId: string,
  until: Date,
  fingerprint: string,
  actor: Actor
): Promise<CreateResult> {
  await settlePendingRuns()

  const preview = await previewInvoice(projectId, until)
  if (preview.fingerprint !== fingerprint)
    return refuse("changed", "The invoice changed since it was previewed.")
  if (preview.problems.length)
    return refuse("blocked", preview.problems.map((p) => p.message).join(" "))
  const number = preview.invoiceNumber!
  const runId = randomUUID()

  // Xero answers 200 and overwrites the invoice when a number is reused.
  const existing = await listInvoicesByNumberPrefix(numberPrefix(preview.code!))
  if (numberTaken(existing, number, runId))
    return refuse(
      "number_taken",
      `Invoice number ${number} is already in Xero.`
    )
  const held = await ledgerNumbers(projectId)
  if (nextInvoiceNumber(preview.code!, [...existing, ...held]) !== number)
    return refuse(
      "number_changed",
      `The next invoice number is no longer ${number}.`
    )

  const item = await getItem(preview.itemCode!)
  const rate = preview.lines[0]?.unitPriceGbp
  if (
    !item?.isSold ||
    !item.taxType ||
    item.unitPrice === null ||
    !new D(item.unitPrice).eq(rate)
  )
    return refuse(
      "item_changed",
      `Item ${preview.itemCode} is missing, not sold or priced differently in Xero.`
    )
  const taxType = item.taxType

  await db.transaction(async (tx) => {
    await tx.insert(invoiceRun).values({
      id: runId,
      projectId,
      windowFrom: new Date(preview.window.from),
      windowTo: until,
      cutoffAt: until,
      status: "pending",
      source: actor.source,
      xeroInvoiceNumber: number,
      totalGbp: preview.totalGbp,
      solidtimeTotalGbp: preview.solidtimeTotalGbp,
      dueDate: preview.dueDate,
      createdBy: actor.source === "manual" ? actor.userId : null,
    })
    await tx.insert(invoiceRunEntry).values(
      preview.entries.map((e) => ({
        runId,
        timeEntryId: e.id,
        durationSeconds: e.seconds,
      }))
    )
  })

  try {
    const posted = await postDraftInvoice({
      runId,
      contactId: preview.contactId!,
      number,
      date: preview.invoiceDate,
      dueDate: preview.dueDate,
      lines: preview.lines.map((l) => ({
        itemCode: preview.itemCode!,
        description: l.description,
        quantity: l.days,
        unitAmount: l.unitPriceGbp,
        lineAmount: l.totalGbp,
        taxType,
      })),
    })
    await markCreated(runId, posted.id, posted.number ?? number)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (isRejection(err)) {
      await markFailed(runId, message)
      return refuse("rejected", message, runId)
    }
    return refuse(
      "interrupted",
      `Xero did not answer; the next invoice will settle run ${runId}. ${message}`,
      runId
    )
  }

  const tagging = await retagRunLocked(runId).catch((): RetagResult => ({
    tagged: 0,
    failed: preview.entries.length,
    runTagged: false,
    disabled: false,
  }))
  return {
    ok: true,
    runId,
    invoiceNumber: number,
    status: tagging.runTagged ? "tagged" : "created",
    tagging,
  }
}

/**
 * Create the previewed draft invoice in Xero and record it. Holds the `invoice`
 * lease so only one create runs at a time; refuses, posting nothing, when the
 * preview has changed or its number is no longer free.
 */
export async function createInvoice(
  projectId: string,
  until: Date,
  fingerprint: string,
  actor: Actor
): Promise<CreateResult> {
  const leased = await withInvoiceLease(() =>
    createLocked(projectId, until, fingerprint, actor)
  )
  return leased.held
    ? leased.value
    : refuse("busy", "Another invoice is being created.")
}
