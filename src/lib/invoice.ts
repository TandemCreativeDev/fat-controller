import Decimal from "decimal.js"

import { addDays } from "@/lib/forecast"

/**
 * Invoice maths: pure functions, no I/O. The stores load the inputs. Money and
 * days cross this boundary as strings; all arithmetic uses decimal.js with
 * half-up rounding, never floats.
 */

const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP })
type Dec = InstanceType<typeof D>

const ZERO = new D(0)
const SECONDS_PER_HOUR = 3600

const penny = (d: Decimal.Value) => new D(d).toDecimalPlaces(2)
const sum = (xs: Dec[]) => xs.reduce((t, x) => t.plus(x), ZERO)

export type LineSplit = "single" | "member"

export type SecondsGroup = { key: string; seconds: number }

export const SINGLE_KEY = "all"

/** Sum entry durations per grouping key, ordered by key. */
export function groupSeconds(
  entries: { userId: string; seconds: number }[],
  split: LineSplit
): SecondsGroup[] {
  const totals = new Map<string, number>()
  for (const e of entries) {
    const key = split === "member" ? e.userId : SINGLE_KEY
    totals.set(key, (totals.get(key) ?? 0) + e.seconds)
  }
  return [...totals]
    .map(([key, seconds]) => ({ key, seconds }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

/** Which way an invoice's days go to a multiple of the rounding step. */
export const ROUNDING_DIRECTIONS = ["nearest", "up", "down"] as const
export type RoundingDirection = (typeof ROUNDING_DIRECTIONS)[number]

export type PricingInput = {
  hoursPerDay: Decimal.Value
  /** Days go to a multiple of this: half up to the nearest unless `direction` says otherwise. */
  rounding: Decimal.Value
  direction?: RoundingDirection
  chargeRateGbp: Decimal.Value
  /** The most days one invoice bills; null is no cap. */
  maxDays: Decimal.Value | null
}

export type PricedLine = {
  key: string
  seconds: number
  /** Four decimal places. */
  days: string
  unitPriceGbp: string
  totalGbp: string
}

const ROUND_MODE = {
  nearest: Decimal.ROUND_HALF_UP,
  up: Decimal.ROUND_CEIL,
  down: Decimal.ROUND_FLOOR,
} as const

const toStep = (
  days: Dec,
  step: Dec,
  direction: RoundingDirection = "nearest"
) => days.div(step).toDecimalPlaces(0, ROUND_MODE[direction]).times(step)

const exact = (seconds: number, hoursPerDay: Decimal.Value) =>
  new D(seconds).div(new D(hoursPerDay).times(SECONDS_PER_HOUR))

/** Seconds to days, unrounded, to four places. */
export const exactDays = (seconds: number, hoursPerDay: Decimal.Value) =>
  exact(seconds, hoursPerDay).toFixed(4)

function quantise(
  seconds: number,
  hoursPerDay: Decimal.Value,
  rounding: Decimal.Value,
  direction: RoundingDirection = "nearest"
): Dec {
  if (new D(hoursPerDay).lte(0) || new D(rounding).lte(0))
    throw new Error("Hours per day and day rounding must be positive")
  return toStep(exact(seconds, hoursPerDay), new D(rounding), direction)
}

/** Seconds to days, rounded half up to the nearest `rounding`. */
export const quantiseDays = (
  seconds: number,
  hoursPerDay: Decimal.Value,
  rounding: Decimal.Value
) => quantise(seconds, hoursPerDay, rounding).toFixed(4)

/**
 * Cut `days` down so they total `cap`, in whole steps. Each line keeps its share
 * rounded down, and the steps left over go to the largest remainders first.
 */
function scaleToCap(days: Dec[], cap: Dec, step: Dec): Dec[] {
  const units = days.map((d) => d.div(step))
  const total = sum(units)
  const capUnits = cap.div(step)
  const exact = units.map((u) => u.times(capUnits).div(total))
  const floors = exact.map((e) => e.floor())
  let left = capUnits.minus(sum(floors)).toNumber()
  const byRemainder = exact
    .map((e, i) => ({ i, rest: e.minus(floors[i]) }))
    .sort((a, b) => b.rest.comparedTo(a.rest) || a.i - b.i)
  for (const { i } of byRemainder) {
    if (left <= 0) break
    floors[i] = floors[i].plus(1)
    left--
  }
  return floors.map((f) => f.times(step))
}

/**
 * Price each group on its own: days rounded to the increment, then days times
 * the charge rate to the penny. A cap on the invoice's days shrinks the lines
 * to fit, as the forecast does for a capped invoice.
 */
export function priceLines(
  groups: SecondsGroup[],
  p: PricingInput
): {
  lines: PricedLine[]
  totalDays: string
  totalGbp: string
  /** The days rounded, before any cap cut them. */
  roundedDays: string
} {
  if (new D(p.hoursPerDay).lte(0) || new D(p.rounding).lte(0))
    throw new Error("Hours per day and day rounding must be positive")
  if (new D(p.chargeRateGbp).lt(0))
    throw new Error("The charge rate cannot be negative")
  const step = new D(p.rounding)
  const rate = new D(p.chargeRateGbp)

  const rounded = groups.map((g) =>
    quantise(g.seconds, p.hoursPerDay, step, p.direction)
  )
  let days = rounded
  if (p.maxDays !== null && days.length > 0) {
    const cap = new D(p.maxDays).div(step).floor().times(step)
    if (sum(days).gt(cap)) days = scaleToCap(days, cap, step)
  }

  const lines = groups.map((g, i) => ({
    key: g.key,
    seconds: g.seconds,
    days: days[i].toFixed(4),
    unitPriceGbp: rate.toFixed(2),
    totalGbp: penny(days[i].times(rate)).toFixed(2),
  }))
  return {
    lines,
    totalDays: sum(days).toFixed(4),
    totalGbp: sum(lines.map((l) => new D(l.totalGbp))).toFixed(2),
    roundedDays: sum(rounded).toFixed(4),
  }
}

/**
 * The direction whose invoice leaves the rounding balance nearest zero, given
 * each direction's balance afterwards in days; nearest wins a tie.
 */
export function suggestDirection(
  after: Record<RoundingDirection, string>
): RoundingDirection {
  return ROUNDING_DIRECTIONS.reduce((best, d) =>
    new D(after[d]).abs().lt(new D(after[best]).abs()) ? d : best
  )
}

/**
 * What Solidtime itself would bill: the summed duration at the hourly rate,
 * rounded half up once, as its aggregate cost does.
 */
export function solidtimeTotal(
  seconds: number,
  hourlyRateGbp: Decimal.Value
): string {
  return penny(
    new D(seconds).times(hourlyRateGbp).div(SECONDS_PER_HOUR)
  ).toFixed(2)
}

/** The invoiced total minus the Solidtime total. */
export const difference = (invoicedGbp: string, solidtimeGbp: string) =>
  new D(invoicedGbp).minus(solidtimeGbp).toFixed(2)

/** The start every invoice number of a project code shares. */
export const numberPrefix = (code: string) => `${code}-I`

function sequenceOf(number: string | null, prefix: string): number | null {
  if (!number || number.length <= prefix.length) return null
  if (number.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase())
    return null
  const digits = number.slice(prefix.length)
  return /^\d+$/.test(digits) ? Number(digits) : null
}

/** Whether the text is an invoice number under the prefix: the prefix, in any case, then digits only. */
export const isNumberUnder = (text: string, prefix: string) =>
  sequenceOf(text, prefix) !== null

export type NumberedInvoice = { number: string | null; status: string }

/**
 * The number after the highest sequence among the project's invoices. A deleted
 * invoice frees its number; a voided one keeps it taken. Prefixes match ignoring
 * case, as Xero matches a posted number.
 */
export function nextInvoiceNumber(
  code: string,
  existing: NumberedInvoice[]
): string {
  const prefix = numberPrefix(code)
  let highest = 0
  for (const inv of existing) {
    if (inv.status.toUpperCase() === "DELETED") continue
    const sequence = sequenceOf(inv.number, prefix)
    if (sequence !== null && sequence > highest) highest = sequence
  }
  return `${prefix}${String(highest + 1).padStart(2, "0")}`
}

/** Whether a live invoice other than the one with this reference holds the number. */
export function numberTaken(
  existing: (NumberedInvoice & { reference?: string | null })[],
  number: string,
  reference: string
): boolean {
  return existing.some(
    (inv) =>
      inv.number?.toLowerCase() === number.toLowerCase() &&
      inv.status.toUpperCase() !== "DELETED" &&
      inv.reference !== reference
  )
}

/** The due date: the invoice date plus the project's payment terms. */
export const dueDate = (invoiceDate: string, termsDays: number) =>
  addDays(invoiceDate, termsDays)

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
]
const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
]

const DEFAULT_TAG_LAYOUT = "02/01"
const LAYOUT_TOKENS = /January|Jan|Monday|Mon|2006|06|01|02|_2|1|2/g

/** Format a `YYYY-MM-DD` date with a Go-style layout (`02/01`, `2006-01-02`, `Jan 2`). */
function formatDate(date: string, layout: string): string {
  const [y, m, d] = date.split("-").map(Number)
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]
  const month = MONTHS[m - 1]
  const two = (n: number) => String(n).padStart(2, "0")
  return layout.replace(LAYOUT_TOKENS, (token) => {
    switch (token) {
      case "January":
        return month
      case "Jan":
        return month.slice(0, 3)
      case "Monday":
        return weekday
      case "Mon":
        return weekday.slice(0, 3)
      case "2006":
        return String(y)
      case "06":
        return two(y % 100)
      case "01":
        return two(m)
      case "02":
        return two(d)
      case "_2":
        return String(d).padStart(2, " ")
      case "1":
        return String(m)
      default:
        return String(d)
    }
  })
}

export class TagTemplateError extends Error {}

const TAG_PLACEHOLDER = /\{(start|end|number)(?::([^{}]*))?\}/g

/**
 * Fill a tag template: `{number}` is the invoice number, and `{start}` and
 * `{end}` are the window's dates, each optionally followed by a date layout
 * (`{end:2006-01-02}`, default `02/01`). An empty template means no tagging.
 */
export function renderTagName(
  template: string,
  parts: { start: string; end: string; number: string }
): string {
  const name = template.replace(
    TAG_PLACEHOLDER,
    (match, key: "start" | "end" | "number", layout?: string) => {
      if (key === "number") return layout === undefined ? parts.number : match
      return formatDate(parts[key], layout || DEFAULT_TAG_LAYOUT)
    }
  )
  if (/[{}]/.test(name))
    throw new TagTemplateError(
      `Invalid tag template "${template}": only {number}, {start} and {end}, the dates with an optional :layout, are understood`
    )
  if (template.includes("{number") && parts.number === "")
    throw new TagTemplateError(
      `There is no invoice number to fill {number} in "${template}"`
    )
  return name
}

/**
 * What Solidtime would bill for the entries, summed over the Solidtime projects
 * (seconds and hourly rate in pence). Null when any project has no rate.
 */
export function solidtimeTotalOf(
  projects: { seconds: number; hourlyRatePence: number | null }[]
): string | null {
  if (projects.length === 0 || projects.some((p) => p.hourlyRatePence === null))
    return null
  return sum(
    projects.map(
      (p) =>
        new D(solidtimeTotal(p.seconds, new D(p.hourlyRatePence!).div(100)))
    )
  ).toFixed(2)
}

/** Hours to two decimal places. */
export const hoursOf = (seconds: number) =>
  new D(seconds).div(SECONDS_PER_HOUR).toFixed(2)

export type CatalogueItem = {
  code: string
  isSold: boolean
  salesUnitPrice: string | null
}

export type ItemSource = "project" | "last_invoice" | "rate"

export type ItemProblemKind =
  | "missing_item"
  | "item_ambiguous"
  | "several_items"
  | "item_not_in_xero"
  | "item_not_sold"
  | "item_price_differs"

export type ItemChoice =
  | { code: string; source: ItemSource }
  | { problem: ItemProblemKind; message: string }

const atRate = (item: CatalogueItem, rate: Decimal.Value) =>
  item.isSold &&
  item.salesUnitPrice !== null &&
  new D(item.salesUnitPrice).eq(rate)

/**
 * The Xero item an invoice bills. The project's own item wins. Otherwise the
 * item on the code's latest invoice, when it is still sold at the charge rate;
 * otherwise the one sold item priced at the rate. Null without a rate.
 */
export function chooseItem(input: {
  projectItem: string | null
  rateGbp: string | null
  lastInvoiceItems: string[]
  items: CatalogueItem[]
}): ItemChoice | null {
  const { projectItem, rateGbp, lastInvoiceItems, items } = input
  const byCode = new Map(items.map((i) => [i.code.toLowerCase(), i]))

  if (projectItem) {
    const item = byCode.get(projectItem.toLowerCase())
    if (!item)
      return {
        problem: "item_not_in_xero",
        message: `Item ${projectItem} is not in the synced Xero items.`,
      }
    if (!item.isSold)
      return {
        problem: "item_not_sold",
        message: `Item ${item.code} is not a sold item in Xero.`,
      }
    if (rateGbp && !atRate(item, rateGbp))
      return {
        problem: "item_price_differs",
        message: `Item ${item.code} is priced differently from the project's charge rate.`,
      }
    return { code: item.code, source: "project" }
  }
  if (!rateGbp) return null

  const rate = `£${new D(rateGbp).toFixed(2)}`
  if (lastInvoiceItems.length > 1)
    return {
      problem: "several_items",
      message: `The latest invoice bills several items (${lastInvoiceItems.join(", ")}). Set the project's Xero item.`,
    }
  const last =
    lastInvoiceItems[0] && byCode.get(lastInvoiceItems[0].toLowerCase())
  if (last && atRate(last, rateGbp))
    return { code: last.code, source: "last_invoice" }

  const matches = items.filter((i) => atRate(i, rateGbp))
  if (matches.length === 1) return { code: matches[0].code, source: "rate" }
  if (matches.length === 0)
    return {
      problem: "missing_item",
      message: `No sold Xero item is priced at the charge rate of ${rate}.`,
    }
  return {
    problem: "item_ambiguous",
    message: `Several sold Xero items are priced at ${rate} (${matches.map((i) => i.code).join(", ")}). Set the project's Xero item.`,
  }
}
