import "server-only"

import { createHash, randomUUID } from "node:crypto"

import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  max,
  not,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm"
import Decimal from "decimal.js"
import { z } from "zod"

import { db } from "@/db"
import {
  invoiceRun,
  invoiceRunDeferredEntry,
  invoiceRunEntry,
  project,
  projectSolidtime,
  solidtimeMember,
  solidtimeProject,
  solidtimeTag,
  solidtimeTimeEntry,
  syncCursor,
  syncRun,
  xeroConnection,
  xeroInvoice,
  xeroInvoiceLine,
  xeroItem,
} from "@/db/schema"
import { londonDate } from "@/lib/forecast"
import { formatAsOf } from "@/lib/format"
import {
  chooseItem,
  dueDate as dueDateOf,
  groupSeconds,
  type ItemProblemKind,
  type ItemSource,
  nextInvoiceNumber,
  numberPrefix,
  numberTaken,
  priceLines,
  renderTagName,
  ROUNDING_DIRECTIONS,
  type RoundingDirection,
  solidtimeTotalOf,
  TagTemplateError,
  difference,
  exactDays,
} from "@/lib/invoice"
import {
  markCreated,
  markFailed,
  settlePendingRuns,
  withInvoiceLease,
} from "@/lib/invoice-ledger"
import { applyReconcileLocked, reconcileReport } from "@/lib/reconcile-store"
import { getSettings } from "@/lib/settings-store"
import { londonMidnight } from "@/lib/solidtime/records"
import { retagRunLocked, type RetagResult } from "@/lib/solidtime/tags"
import {
  getItem,
  isRejection,
  listInvoicesByNumberPrefix,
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
  | ItemProblemKind
  | "no_entries"
  | "sync_stale"
  | "invalid_tag_template"

export type Problem = { kind: ProblemKind; message: string }

export type RunningTimer = {
  entryId: string
  userId: string
  name: string
  /** When the timer started, as an ISO instant. */
  since: string
}

export type Warning =
  | { kind: "flagged_invoices"; count: number; message: string }
  | { kind: "timer_running"; timers: RunningTimer[]; message: string }

export type PreviewLine = {
  description: string
  seconds: number
  days: string
  unitPriceGbp: string
  totalGbp: string
}

/** What the invoice bills if its days go this way. */
export type RoundingOption = {
  direction: RoundingDirection
  totalDays: string
  totalGbp: string
  /** Days its rounding alone leaves unbilled, before any cap; negative when it bills more than was tracked. */
  roundingDays: string
}

export type InvoicePreview = {
  projectId: string
  projectName: string
  code: string | null
  contactId: string | null
  itemCode: string | null
  /** Where the item came from: set on the project, the code's latest invoice, or the one item at the rate. */
  itemSource: ItemSource | null
  /** The window (cutoff, until], as ISO instants. */
  window: { from: string; to: string }
  invoiceDate: string
  dueDate: string
  invoiceNumber: string | null
  /** Which way these lines' days were rounded. */
  direction: RoundingDirection
  lines: PreviewLine[]
  totalDays: string
  /** The entries' days before rounding. */
  exactDays: string
  /** The invoice each way of rounding gives, nearest first. */
  roundings: RoundingOption[]
  totalGbp: string
  solidtimeTotalGbp: string | null
  differenceGbp: string | null
  entries: { id: string; seconds: number }[]
  /** How many of the entries started before the window: timers an earlier run left running, and time logged late. */
  carriedOver: number
  warnings: Warning[]
  problems: Problem[]
  fingerprint: string
}

const rawRateSchema = z.looseObject({ billable_rate: z.number().nullish() })

const notBilled = sql`not exists (select 1 from invoice_run_entry e where e.time_entry_id = ${solidtimeTimeEntry.id})`

/**
 * Whether the entry carries a tag naming an invoice under the number prefix,
 * as the reconcile reads them: the prefix then digits, or the number of an
 * invoice Xero or the ledger holds.
 */
export const taggedForANumber = (prefix: SQL) =>
  sql`exists (select 1 from ${solidtimeTag} t where ${solidtimeTimeEntry.raw}->'tags' ? t.id::text and upper(left(t.name, length(${prefix}))) = upper(${prefix}) and (substr(t.name, length(${prefix}) + 1) ~ '^[0-9]+$' or exists (select 1 from xero_invoice x where x.type = 'ACCREC' and upper(x.invoice_number) = upper(t.name)) or exists (select 1 from invoice_run r where upper(r.xero_invoice_number) = upper(t.name) and r.status in ('pending', 'created', 'tagged', 'released'))))`

/**
 * Entries that must be billed whatever their start: those a live run left out
 * because their timer was running, and those a deleted or voided invoice freed.
 * They follow the entry, not the run's project, so an entry moved to another
 * project in Solidtime is billed there. A freed entry that started by
 * `flaggedAt`, the latest sent time of the project's flagged invoices, is left
 * out: that invoice, raised outside the app, may have billed it.
 */
const deferred = (flaggedAt: Date | null) => {
  const live = sql`exists (select 1 from invoice_run_deferred_entry d join invoice_run r on r.id = d.run_id where d.time_entry_id = ${solidtimeTimeEntry.id} and r.status in ('created', 'tagged'))`
  const freed = sql`(exists (select 1 from invoice_run_deferred_entry d join invoice_run r on r.id = d.run_id where d.time_entry_id = ${solidtimeTimeEntry.id} and r.status = 'released') or exists (select 1 from invoice_run_released_entry x where x.time_entry_id = ${solidtimeTimeEntry.id}))`
  return flaggedAt
    ? sql`(${live} or (${freed} and ${solidtimeTimeEntry.start} > ${flaggedAt.toISOString()}::timestamptz))`
    : sql`(${live} or ${freed})`
}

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
        inArray(invoiceRun.status, ["pending", "created", "tagged", "released"])
      )
    )

/** The sales invoice numbers under the prefix that Xero holds, with their status. */
const xeroNumbersUnder = (prefix: string) =>
  db
    .select({ number: xeroInvoice.invoiceNumber, status: xeroInvoice.status })
    .from(xeroInvoice)
    .where(
      and(
        eq(xeroInvoice.type, "ACCREC"),
        sql`starts_with(upper(${xeroInvoice.invoiceNumber}), ${prefix.toUpperCase()})`
      )
    )

/** Whether the entry carries a tag naming the invoice number. */
const taggedWith = (number: string) =>
  sql`exists (select 1 from ${solidtimeTag} t where upper(t.name) = ${number.toUpperCase()} and ${solidtimeTimeEntry.raw}->'tags' ? t.id::text)`

/**
 * Per project, the entries on any Solidtime project mapped to it, prepaid ones
 * included, tagged with the number its next invoice will take: the preview
 * bills them whenever they were logged.
 */
export async function nextNumberTaggedEntryIds(): Promise<
  Record<string, string[]>
> {
  const [projects, maps] = await Promise.all([
    db
      .select({ id: project.id, code: project.code })
      .from(project)
      .where(isNotNull(project.code)),
    db.select().from(projectSolidtime),
  ])
  const out: Record<string, string[]> = {}
  for (const p of projects) {
    const mapped = maps
      .filter((m) => m.projectId === p.id)
      .map((m) => m.solidtimeProjectId)
    if (mapped.length === 0) continue
    const [xero, ledger] = await Promise.all([
      xeroNumbersUnder(numberPrefix(p.code!)),
      ledgerNumbers(p.id),
    ])
    const next = nextInvoiceNumber(p.code!, [...xero, ...ledger])
    const rows = await db
      .select({ id: solidtimeTimeEntry.id })
      .from(solidtimeTimeEntry)
      .where(
        and(inArray(solidtimeTimeEntry.projectId, mapped), taggedWith(next))
      )
    if (rows.length) out[p.id] = rows.map((r) => r.id)
  }
  return out
}

/** The distinct item codes on the latest live sales invoice under the prefix that bills an item. */
async function latestInvoiceItems(prefix: string): Promise<string[]> {
  const [latest] = await db
    .select({ id: xeroInvoice.invoiceId })
    .from(xeroInvoice)
    .where(
      and(
        eq(xeroInvoice.type, "ACCREC"),
        notInArray(xeroInvoice.status, ["DELETED", "VOIDED"]),
        sql`starts_with(upper(${xeroInvoice.invoiceNumber}), ${prefix.toUpperCase()})`,
        sql`exists (select 1 from ${xeroInvoiceLine} l where l.invoice_id = ${xeroInvoice.invoiceId} and l.item_code is not null)`
      )
    )
    .orderBy(
      sql`${xeroInvoice.date} desc nulls last`,
      desc(xeroInvoice.updatedAt)
    )
    .limit(1)
  if (!latest) return []
  const lines = await db
    .selectDistinct({ code: xeroInvoiceLine.itemCode })
    .from(xeroInvoiceLine)
    .where(
      and(
        eq(xeroInvoiceLine.invoiceId, latest.id),
        isNotNull(xeroInvoiceLine.itemCode)
      )
    )
  return lines.map((l) => l.code!).sort()
}

/** The newest finish of the syncs a preview depends on: Xero invoices and Solidtime time. */
export async function lastCompleteSync(): Promise<Date | null> {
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
 * every finished, unbilled entry in `(cutoff, until]`, any an earlier run left
 * out while its timer ran, and any logged late: finished and unbilled but
 * started before the cutoff. Reads the database only: it never calls Xero or
 * Solidtime.
 */
export async function previewInvoice(
  projectId: string,
  until: Date,
  direction: RoundingDirection = "nearest"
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
  const maps = await db
    .select({
      id: projectSolidtime.solidtimeProjectId,
      prepaid: projectSolidtime.prepaid,
    })
    .from(projectSolidtime)
    .where(eq(projectSolidtime.projectId, projectId))
  const mappedIds = maps.map((m) => m.id)
  // Prepaid projects' time is already paid for: only a tag puts it on an invoice.
  const solidtimeIds = maps.filter((m) => !m.prepaid).map((m) => m.id)

  const [
    [connection],
    items,
    lastInvoiceItems,
    [lastRun],
    unrecorded,
    xeroNumbers,
    runNumbers,
    syncedAt,
  ] = await Promise.all([
    db
      .select({ scopes: xeroConnection.scopes })
      .from(xeroConnection)
      .where(eq(xeroConnection.id, "xero")),
    db
      .select({
        code: xeroItem.code,
        isSold: xeroItem.isSold,
        salesUnitPrice: xeroItem.salesUnitPrice,
      })
      .from(xeroItem),
    prefix ? latestInvoiceItems(prefix) : Promise.resolve([]),
    db
      .select({ at: max(invoiceRun.cutoffAt) })
      .from(invoiceRun)
      .where(
        and(
          eq(invoiceRun.projectId, projectId),
          inArray(invoiceRun.status, ["created", "tagged"])
        )
      ),
    reconcileReport(projectId).then((r) =>
      r.flatMap((p) => p.rows).filter((row) => !row.recorded)
    ),
    prefix ? xeroNumbersUnder(prefix) : Promise.resolve([]),
    ledgerNumbers(projectId),
    lastCompleteSync(),
  ])

  const flagged = unrecorded.filter((row) => row.outcome === "flagged")
  // A matched invoice the reconcile has yet to record still billed its entries.
  const billedByReconcile = new Set(
    unrecorded
      .filter((row) => row.outcome === "matched" || row.outcome === "resolved")
      .flatMap((row) => row.entryIds)
  )
  const fromRun = lastRun?.at ?? null
  // An invoice that could not be matched has no run, so its own sent time stands in.
  const fromInvoice = flagged.length
    ? new Date(Math.max(...flagged.map((f) => f.sentAt.getTime())))
    : null
  const startDate = settings.forecast_start_date
  const previous =
    fromRun || fromInvoice
      ? new Date(Math.max(fromRun?.getTime() ?? 0, fromInvoice?.getTime() ?? 0))
      : null
  const startCutoff = startDate
    ? new Date(londonMidnight(startDate).getTime() - MS)
    : new Date(0)
  const cutoff = previous ?? startCutoff

  const existing = [...xeroNumbers, ...runNumbers]
  const invoiceNumber = code ? nextInvoiceNumber(code, existing) : null
  // An entry tagged with the number this invoice will take goes on it, whenever it was logged.
  const taggedForThis = invoiceNumber ? taggedWith(invoiceNumber) : sql`false`
  // Time logged after an invoice passed goes on the next one, back to the
  // forecast start. Up to a flagged invoice, and up to the last past invoice
  // the reconcile recorded before the app's first run, is history an invoice
  // the app did not make may have billed or left out on purpose; so is the
  // window of a past invoice recorded after it.
  const runWindows = await db
    .select({
      source: invoiceRun.source,
      windowFrom: invoiceRun.windowFrom,
      cutoffAt: invoiceRun.cutoffAt,
    })
    .from(invoiceRun)
    .where(
      and(
        eq(invoiceRun.projectId, projectId),
        inArray(invoiceRun.status, ["created", "tagged"])
      )
    )
  const appFrom = runWindows
    .filter((r) => r.source !== "reconciled")
    .reduce<Date | null>(
      (min, r) => (min && min <= r.windowFrom ? min : r.windowFrom),
      null
    )
  const reconciled = runWindows.filter((r) => r.source === "reconciled")
  const lateFloor = new Date(
    Math.max(
      startCutoff.getTime(),
      fromInvoice?.getTime() ?? 0,
      ...reconciled
        .filter((r) => !appFrom || r.cutoffAt <= appFrom)
        .map((r) => r.cutoffAt.getTime())
    )
  )
  const loggedLate = and(
    gt(solidtimeTimeEntry.start, lateFloor),
    isNotNull(solidtimeTimeEntry.end),
    // Time tagged for another invoice belongs to that one.
    prefix ? sql`not ${taggedForANumber(sql`${prefix}`)}` : undefined,
    ...reconciled
      .filter((r) => appFrom && r.cutoffAt > appFrom)
      .map((r) =>
        not(
          and(
            gt(solidtimeTimeEntry.start, r.windowFrom),
            lte(solidtimeTimeEntry.start, r.cutoffAt)
          )!
        )
      )
  )
  const inWindow = and(
    lte(solidtimeTimeEntry.start, until),
    or(
      and(
        inArray(solidtimeTimeEntry.projectId, solidtimeIds),
        or(
          gt(solidtimeTimeEntry.start, cutoff),
          deferred(fromInvoice),
          loggedLate
        )
      ),
      and(inArray(solidtimeTimeEntry.projectId, mappedIds), taggedForThis)
    )
  )
  const [windowRows, running, members, stProjects] = mappedIds.length
    ? await Promise.all([
        db
          .select({
            id: solidtimeTimeEntry.id,
            userId: solidtimeTimeEntry.userId,
            projectId: solidtimeTimeEntry.projectId,
            start: solidtimeTimeEntry.start,
            seconds: solidtimeTimeEntry.durationSeconds,
            tagged: sql<boolean>`${taggedForThis}`,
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
          .select({
            id: solidtimeTimeEntry.id,
            userId: solidtimeTimeEntry.userId,
            start: solidtimeTimeEntry.start,
          })
          .from(solidtimeTimeEntry)
          .where(and(inWindow, isNull(solidtimeTimeEntry.end)))
          .orderBy(solidtimeTimeEntry.start, solidtimeTimeEntry.id),
        db
          .select({
            userId: solidtimeMember.userId,
            name: solidtimeMember.name,
          })
          .from(solidtimeMember),
        db
          .select({ id: solidtimeProject.id, raw: solidtimeProject.raw })
          .from(solidtimeProject)
          .where(inArray(solidtimeProject.id, mappedIds)),
      ])
    : [[], [], [], []]

  const entryRows = windowRows.filter((e) => !billedByReconcile.has(e.id))

  // A first invoice's window opens just before its earliest entry, so its tag starts on that day.
  const earliest = entryRows.reduce<Date | null>(
    (min, e) => (min && min <= e.start ? min : e.start),
    null
  )
  const windowFrom =
    previous ?? (earliest ? new Date(earliest.getTime() - MS) : cutoff)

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
  const item = chooseItem({
    projectItem: proj.xeroItemCode,
    rateGbp: proj.chargeRateGbp,
    lastInvoiceItems,
    items,
  })
  const chosen = item && "code" in item ? item : null
  if (item && "problem" in item) problem(item.problem, item.message)
  if (entryRows.length === 0)
    problem("no_entries", "There is no unbilled time in this window.")
  if (!syncedAt || londonDate(syncedAt) < today)
    problem("sync_stale", "Xero and Solidtime have not both synced today.")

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
  const groups = groupSeconds(
    entryRows.map((e) => ({ userId: e.userId, seconds: e.seconds })),
    split
  )
  const price = (d: RoundingDirection) =>
    priceLines(groups, {
      hoursPerDay: settings.hours_per_day,
      rounding: settings.invoice_day_rounding,
      direction: d,
      chargeRateGbp: proj.chargeRateGbp ?? 0,
      maxDays: proj.maxDaysPerInvoice,
    })
  const priced = price(direction)
  const exact = exactDays(
    entryRows.reduce((t, e) => t + e.seconds, 0),
    settings.hours_per_day
  )
  const roundings = ROUNDING_DIRECTIONS.map((d) => {
    const { totalDays, totalGbp, roundedDays } = price(d)
    return {
      direction: d,
      totalDays,
      totalGbp,
      roundingDays: new Decimal(exact).minus(roundedDays).toFixed(4),
    }
  })
  const lineDescription = (key: string) =>
    split === "member" ? (names.get(key) ?? key) : proj.name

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

  const warnings: Warning[] = []
  if (flagged.length > 0)
    warnings.push({
      kind: "flagged_invoices",
      count: flagged.length,
      message: `${flagged.length} ${flagged.length === 1 ? "invoice" : "invoices"} under this code could not be matched to time entries, so ${flagged.length === 1 ? "its time is" : "their time is"} not in the ledger.`,
    })
  if (running.length > 0) {
    const timers = running.map((r) => ({
      entryId: r.id,
      userId: r.userId,
      name: names.get(r.userId) ?? "Someone",
      since: r.start.toISOString(),
    }))
    const who = timers
      .map((t) => `${t.name} (since ${formatAsOf(new Date(t.since))})`)
      .join(", ")
    warnings.push({
      kind: "timer_running",
      timers,
      message: `${timers.length === 1 ? "A timer is" : "Timers are"} still running: ${who}. That time is left off this invoice and goes on the next one once stopped.`,
    })
  }
  const body = {
    projectId,
    projectName: proj.name,
    code,
    contactId: proj.xeroContactId,
    itemCode: chosen?.code ?? null,
    itemSource: chosen?.source ?? null,
    window: { from: windowFrom.toISOString(), to: until.toISOString() },
    invoiceDate: today,
    dueDate: dueDateOf(today, proj.paymentTermsDays),
    invoiceNumber,
    roundings,
    exactDays: exact,
    solidtimeTotalGbp,
    entries: entryRows.map((e) => ({ id: e.id, seconds: e.seconds })),
    carriedOver: entryRows.filter((e) => e.start <= cutoff && !e.tagged).length,
    warnings,
    problems,
  }
  // Signed before rounding one way: `roundings` holds every way's totals and
  // the groups are the lines unrounded, so each choice shares the fingerprint.
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        ...body,
        groups: groups.map((g) => ({
          key: g.key,
          seconds: g.seconds,
          description: lineDescription(g.key),
        })),
      })
    )
    .digest("hex")
  return {
    ...body,
    direction,
    lines: priced.lines.map((l) => ({
      description: lineDescription(l.key),
      seconds: l.seconds,
      days: l.days,
      unitPriceGbp: l.unitPriceGbp,
      totalGbp: l.totalGbp,
    })),
    totalDays: priced.totalDays,
    totalGbp: priced.totalGbp,
    differenceGbp:
      solidtimeTotalGbp === null
        ? null
        : difference(priced.totalGbp, solidtimeTotalGbp),
    fingerprint,
  }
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

async function createLocked(
  projectId: string,
  until: Date,
  fingerprint: string,
  actor: Actor,
  direction: RoundingDirection
): Promise<CreateResult> {
  await settlePendingRuns()
  await applyReconcileLocked()

  const preview = await previewInvoice(projectId, until, direction)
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
    const timers = preview.warnings.flatMap((w) =>
      w.kind === "timer_running" ? w.timers : []
    )
    if (timers.length)
      await tx.insert(invoiceRunDeferredEntry).values(
        timers.map((t) => ({
          runId,
          timeEntryId: t.entryId,
          userId: t.userId,
          startedAt: new Date(t.since),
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
  actor: Actor,
  direction: RoundingDirection = "nearest"
): Promise<CreateResult> {
  const held = await withInvoiceLease(() =>
    createLocked(projectId, until, fingerprint, actor, direction)
  )
  return held ? held.value : refuse("busy", "Another invoice is being created.")
}
