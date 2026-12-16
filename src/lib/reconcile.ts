import Decimal from "decimal.js"
import { z } from "zod"

import { addDays } from "@/lib/forecast"
import {
  exactDays,
  groupSeconds,
  isNumberUnder,
  priceLines,
  type LineSplit,
} from "@/lib/invoice"
import { londonMidnight } from "@/lib/solidtime/records"

/**
 * The reconcile engine: pure functions that match each past Xero sales invoice
 * of a project to the time entries it billed. No I/O; the store loads the
 * inputs and records the result.
 */

const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP })

const BILLING_STATUSES = ["AUTHORISED", "PAID"]
/** Whether an invoice in this status bills time: a draft, voided or deleted one does not. */
export const billsTime = (status: string) =>
  BILLING_STATUSES.includes(status.toUpperCase())

const HOSTING_WORDS = ["hosting", "domain", "renewal"]

export type DecisionKind = "window" | "lump_sum" | "skip"

export type Outcome =
  "matched" | "skipped" | "flagged" | "resolved" | "recorded"

export type Pattern = "arrears" | "lump_sum" | "mixed"

/** A line as Xero holds it: no item code is a free-text line, and days are the line's quantity. */
export type ReconcileLine = {
  itemCode: string | null
  description: string | null
  days: string | null
}

export type ReconcileInvoice = {
  id: string
  number: string
  status: string
  /** `YYYY-MM-DD`. */
  date: string
  /** Null when Xero recorded no send; the end of the invoice date in London stands in. */
  sentAt: Date | null
  /**
   * Set when the ledger already holds this invoice as an app-created run: its
   * entries are taken, and it closes its window at the run's cutoff.
   */
  recordedCutoff?: Date
  /** The entries the app-created run billed, with the seconds it billed each, for its figure. */
  recordedSeconds?: ReadonlyMap<string, number>
  lines: ReconcileLine[]
}

export type ReconcileEntry = {
  id: string
  start: Date
  /** Null while a timer is running. */
  seconds: number | null
  userId: string
  /** Never read: every entry counts, billable or not. */
  billable: boolean
  /** Names of the entry's tags. One that is an invoice's number puts the entry on that invoice. */
  tags?: string[]
  /** On a prepaid Solidtime project: a day-rate invoice leaves it out unless tagged for it. */
  prepaid?: boolean
}

export type ReconcileProject = {
  itemCode: string | null
  hoursPerDay: Decimal.Value
  /** Invoiced and tracked days agree when they differ by no more than this. */
  rounding: Decimal.Value
  split: LineSplit
}

export type ReconcileInput = {
  project: ReconcileProject
  invoices: ReconcileInvoice[]
  /** Finished entries on every Solidtime project mapped to the code. */
  entries: ReconcileEntry[]
  /** Entries other runs already billed. */
  ledgerEntryIds: ReadonlySet<string>
  catalogue: { code: string; name: string | null }[]
  /** The project's invoice-number prefix: a tag of it and digits names an invoice, raised or not. */
  numberPrefix?: string
}

export type Decision = {
  kind: DecisionKind
  /** `YYYY-MM-DD`, set exactly for a window. */
  from: string | null
  to: string | null
}

const isoDate = z.iso.date()

/** What a director may answer for a flagged invoice. */
export const decisionSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("window"), from: isoDate, to: isoDate })
    .refine((d) => d.from <= d.to, {
      error: "The window cannot end before it starts",
      path: ["to"],
    }),
  z.object({ kind: z.literal("lump_sum") }),
  z.object({ kind: z.literal("skip") }),
])

export type DaysFigure = {
  invoiced: string
  /** The entries' days, rounded as an invoice would be. */
  tracked: string
  /** The entries' days before rounding. */
  exact: string
  difference: string
  /**
   * Exact less invoiced days, when no more than one rounding step per day-rate
   * line apart; null when the gap is more than rounding (a cap, or other time).
   */
  rounding: string | null
}

export type ReconcileResult = {
  invoiceId: string
  number: string
  outcome: Outcome
  pattern: Pattern | null
  reason: string | null
  /** The window is (windowFrom, windowTo]; null for the first one. */
  windowFrom: Date | null
  windowTo: Date
  /** When the invoice was sent, or the end of its date in London. */
  sentAt: Date
  figure: DaysFigure | null
  entryIds: string[]
  decision: DecisionKind | null
}

/** The instant just before the next London day starts. */
export const endOfLondonDay = (date: string) =>
  new Date(londonMidnight(addDays(date, 1)).getTime() - 1)

const sentTime = (inv: ReconcileInvoice) =>
  inv.recordedCutoff ?? inv.sentAt ?? endOfLondonDay(inv.date)

const byNumber = (a: ReconcileInvoice, b: ReconcileInvoice) =>
  a.number.toLowerCase() < b.number.toLowerCase() ? -1 : 1

/** Invoices in the order they were sent, ties broken by number. */
export function sortedBySent(invoices: ReconcileInvoice[]): ReconcileInvoice[] {
  return [...invoices].sort(
    (a, b) => sentTime(a).getTime() - sentTime(b).getTime() || byNumber(a, b)
  )
}

const lower = (s: string | null) => (s ?? "").toLowerCase()

type Matcher = {
  isDayRate: (l: ReconcileLine) => boolean
  isHosting: (l: ReconcileLine) => boolean
}

function matcher(
  project: ReconcileProject,
  catalogue: ReconcileInput["catalogue"]
): Matcher {
  const names = new Map(catalogue.map((i) => [i.code.toLowerCase(), i.name]))
  const mapped = lower(project.itemCode)
  const describe = (code: string) =>
    `${code} ${names.get(code.toLowerCase()) ?? ""}`.toLowerCase()
  return {
    // A day-rate line is the project's item, any item whose code or name mentions a day (whatever its price or year),
    // or, for an item no longer in the catalogue, a line whose description does.
    isDayRate: (l) => {
      if (!l.itemCode) return false
      const code = l.itemCode.toLowerCase()
      const described = !names.has(code) && lower(l.description).includes("day")
      return code === mapped || described || describe(code).includes("day")
    },
    isHosting: (l) => {
      const text =
        `${l.itemCode ?? ""} ${l.description ?? ""} ${names.get(lower(l.itemCode)) ?? ""}`.toLowerCase()
      return HOSTING_WORDS.some((w) => text.includes(w))
    },
  }
}

function skipReason(inv: ReconcileInvoice, m: Matcher): string | null {
  if (!billsTime(inv.status)) return `status ${inv.status} bills nothing`
  const hostingOnly =
    inv.lines.length > 0 &&
    inv.lines.every((l) => !m.isDayRate(l) && m.isHosting(l))
  if (hostingOnly) return "hosting invoice"
  const dayRate = inv.lines.some(m.isDayRate)
  const freeText = inv.lines.some((l) => !l.itemCode)
  return dayRate || freeText ? null : "no day-rate item or free-text line"
}

const finished = (e: ReconcileEntry) => e.seconds !== null && e.seconds > 0

function unassigned(input: ReconcileInput, assigned: ReadonlySet<string>) {
  return input.entries
    .filter((e) => finished(e) && !assigned.has(e.id))
    .sort((a, b) => a.start.getTime() - b.start.getTime())
}

const inWindow = (pool: ReconcileEntry[], from: Date | null, to: Date) =>
  pool.filter(
    (e) =>
      (from === null || e.start > from) && e.start.getTime() <= to.getTime()
  )

const upper = (s: string) => s.toUpperCase()

export type NumberTag = (tag: string) => boolean

/** Whether a tag on the entry names an invoice. */
const taggedFor = (e: ReconcileEntry, isNumber: NumberTag) =>
  (e.tags ?? []).some(isNumber)

/** A tag naming one of the numbers, or any number under the prefix (the prefix, then digits). */
export function numberTag(numbers: string[], prefix?: string): NumberTag {
  const named = new Set(numbers.map(upper))
  return (t) =>
    named.has(upper(t)) || (prefix !== undefined && isNumberUnder(t, prefix))
}

const inputNumberTag = (input: ReconcileInput) =>
  numberTag(
    input.invoices.map((i) => i.number),
    input.numberPrefix
  )

const ownNumber =
  (inv: ReconcileInvoice): NumberTag =>
  (t) =>
    upper(t) === upper(inv.number)

/**
 * The entries an invoice billed: those tagged with its number when any are,
 * else the untagged ones in its window, leaving out prepaid time when the
 * invoice bills by the day.
 */
function billedBy(
  inv: ReconcileInvoice,
  pool: ReconcileEntry[],
  isNumber: NumberTag,
  from: Date | null,
  to: Date,
  m: Matcher
): ReconcileEntry[] {
  const tagged = pool.filter((e) => taggedFor(e, ownNumber(inv)))
  if (tagged.length) return tagged
  const byDay = inv.lines.some(m.isDayRate)
  return inWindow(
    pool.filter((e) => !taggedFor(e, isNumber) && !(byDay && e.prepaid)),
    from,
    to
  )
}

function trackedDays(entries: ReconcileEntry[], p: ReconcileProject): string {
  return priceLines(
    groupSeconds(
      entries.map((e) => ({ userId: e.userId, seconds: e.seconds! })),
      p.split
    ),
    {
      hoursPerDay: p.hoursPerDay,
      rounding: p.rounding,
      chargeRateGbp: 0,
      maxDays: null,
    }
  ).totalDays
}

/**
 * Days the invoice's day-rate lines billed against the days the entries add up
 * to; null without such lines. `seconds`, when given, is the exact time billed,
 * for a run whose entries may since have left the cache.
 */
function figureOf(
  inv: ReconcileInvoice,
  entries: ReconcileEntry[],
  project: ReconcileProject,
  m: Matcher,
  seconds = entries.reduce((t, e) => t + (e.seconds ?? 0), 0)
): DaysFigure | null {
  const lines = inv.lines.filter(m.isDayRate)
  if (lines.length === 0) return null
  const invoiced = lines.reduce((t, l) => t.plus(l.days ?? 0), new D(0))
  const tracked = new D(trackedDays(entries, project))
  const exact = exactDays(seconds, project.hoursPerDay)
  const gap = new D(exact).minus(invoiced)
  return {
    invoiced: invoiced.toFixed(4),
    tracked: tracked.toFixed(4),
    exact,
    difference: invoiced.minus(tracked).toFixed(4),
    rounding: gap.abs().lte(new D(project.rounding).times(lines.length))
      ? gap.toFixed(4)
      : null,
  }
}

function reconcileOne(
  inv: ReconcileInvoice,
  from: Date | null,
  window: ReconcileEntry[],
  input: ReconcileInput,
  m: Matcher
): ReconcileResult {
  const res: ReconcileResult = {
    invoiceId: inv.id,
    number: inv.number,
    outcome: "matched",
    pattern: null,
    reason: null,
    windowFrom: from,
    windowTo: sentTime(inv),
    sentAt: sentTime(inv),
    figure: null,
    entryIds: [],
    decision: null,
  }
  const dayRateLines = inv.lines.filter(m.isDayRate)
  const other = inv.lines.filter((l) => l.itemCode && !m.isDayRate(l))
  const freeText = inv.lines.some((l) => !l.itemCode)
  res.pattern =
    dayRateLines.length === 0 ? "lump_sum" : freeText ? "mixed" : "arrears"

  const flag = (reason: string): ReconcileResult => ({
    ...res,
    outcome: "flagged",
    reason,
  })

  const tolerance = new D(input.project.rounding)
  res.figure = figureOf(inv, window, input.project, m)
  if (other.length > 0)
    return flag(
      `item is not a day-rate item: ${other.map((l) => l.itemCode).join(", ")}`
    )
  if (window.length === 0) return flag("no entries in the window")
  if (res.figure && new D(res.figure.difference).abs().gt(tolerance))
    return flag("days differ")
  res.entryIds = window.map((e) => e.id)
  return res
}

/**
 * Match past invoices to the time entries they billed, in the order they were
 * sent. Each takes the unassigned finished entries in `(previous sent, this
 * sent]`, except that an entry tagged with an invoice's number goes to that
 * invoice whenever it was logged, and an invoice with tagged entries takes only
 * those. A tag of the project's prefix and digits, for a number not yet raised,
 * keeps its entry out of every window. Invoices that bill nothing are skipped and close no window; a flagged
 * invoice still closes its window but takes no entries.
 */
export function reconcile(
  input: ReconcileInput,
  isNumber: NumberTag = inputNumberTag(input)
): ReconcileResult[] {
  const m = matcher(input.project, input.catalogue)
  const pool = unassigned(input, input.ledgerEntryIds)
  const results: ReconcileResult[] = []
  let previous: Date | null = null
  for (const inv of sortedBySent(input.invoices)) {
    const base = {
      invoiceId: inv.id,
      number: inv.number,
      pattern: null,
      reason: null,
      windowFrom: previous,
      windowTo: sentTime(inv),
      sentAt: sentTime(inv),
      figure: null,
      entryIds: [],
      decision: null,
    }
    if (inv.recordedCutoff) {
      const billed = inv.recordedSeconds ?? new Map<string, number>()
      results.push({
        ...base,
        outcome: "recorded",
        windowFrom: null,
        figure: figureOf(
          inv,
          input.entries
            .filter((e) => billed.has(e.id))
            .map((e) => ({ ...e, seconds: billed.get(e.id)! })),
          input.project,
          m,
          [...billed.values()].reduce((t, s) => t + s, 0)
        ),
      })
      previous = inv.recordedCutoff
      continue
    }
    const reason = skipReason(inv, m)
    if (reason) {
      results.push({ ...base, outcome: "skipped", reason, windowFrom: null })
      continue
    }
    results.push(
      reconcileOne(
        inv,
        previous,
        billedBy(inv, pool, isNumber, previous, sentTime(inv), m),
        input,
        m
      )
    )
    previous = sentTime(inv)
  }
  return results
}

/**
 * `reconcile` with a director's decisions, keyed by Xero invoice id. A skip or a
 * window takes the invoice out of the matching, so its untagged time falls to
 * the next invoice unless a window claims it; time tagged with its number stays
 * on it (a window takes it) or on no invoice (a skip). A lump sum keeps the
 * invoice's own window whatever its figures say.
 */
export function reconcileDecided(
  input: ReconcileInput,
  decisions: ReadonlyMap<string, Decision>
): ReconcileResult[] {
  const assigned = new Set(input.ledgerEntryIds)
  const pool = unassigned(input, assigned)
  const sorted = sortedBySent(input.invoices)
  const isNumber = inputNumberTag(input)
  const m = matcher(input.project, input.catalogue)

  const remaining: ReconcileInvoice[] = []
  const results: ReconcileResult[] = []
  for (const inv of sorted) {
    const d = decisions.get(inv.id)
    if (!d || d.kind === "lump_sum" || inv.recordedCutoff) {
      remaining.push(inv)
      continue
    }
    const windowFrom = d.from ? londonMidnight(d.from) : null
    const windowTo = d.to ? endOfLondonDay(d.to) : sentTime(inv)
    const taken: ReconcileEntry[] = []
    const byDay = inv.lines.some(m.isDayRate)
    if (d.kind === "window" && windowFrom)
      for (const e of pool)
        if (
          !assigned.has(e.id) &&
          (taggedFor(e, ownNumber(inv)) ||
            (!taggedFor(e, isNumber) &&
              !(byDay && e.prepaid) &&
              e.start >= windowFrom &&
              e.start <= windowTo))
        ) {
          taken.push(e)
          assigned.add(e.id)
        }
    results.push({
      invoiceId: inv.id,
      number: inv.number,
      outcome: "resolved",
      pattern: null,
      reason: null,
      windowFrom,
      windowTo,
      sentAt: sentTime(inv),
      figure:
        d.kind === "window" ? figureOf(inv, taken, input.project, m) : null,
      entryIds: taken.map((e) => e.id),
      decision: d.kind,
    })
  }

  const rest: ReconcileInput = {
    ...input,
    invoices: remaining,
    ledgerEntryIds: assigned,
  }
  const restPool = unassigned(rest, assigned)
  for (const res of reconcile(rest, isNumber)) {
    const d = decisions.get(res.invoiceId)
    if (d && res.outcome === "flagged")
      results.push({
        ...res,
        outcome: "resolved",
        decision: d.kind,
        entryIds: billedBy(
          sorted.find((i) => i.id === res.invoiceId)!,
          restPool,
          isNumber,
          res.windowFrom,
          res.windowTo,
          m
        ).map((e) => e.id),
      })
    else results.push(res)
  }

  const order = new Map(sorted.map((inv, i) => [inv.id, i]))
  return results.sort(
    (a, b) => order.get(a.invoiceId)! - order.get(b.invoiceId)!
  )
}

type RoundedRow = Pick<ReconcileResult, "outcome" | "figure" | "decision">

/**
 * Days an invoice's rounding left unbilled: null when its time is not in the
 * ledger, it was decided a lump sum, or its days are further apart than
 * rounding explains.
 */
export const roundingOf = (r: RoundedRow): string | null =>
  r.outcome === "flagged" ||
  r.outcome === "skipped" ||
  r.decision === "lump_sum"
    ? null
    : (r.figure?.rounding ?? null)

/**
 * Days tracked but not billed because of rounding, over every invoice whose
 * time is in the ledger. Negative when rounding billed more than was tracked.
 */
export function roundingBalance(rows: RoundedRow[]): string {
  return rows.reduce((t, r) => t.plus(roundingOf(r) ?? 0), new D(0)).toFixed(4)
}
