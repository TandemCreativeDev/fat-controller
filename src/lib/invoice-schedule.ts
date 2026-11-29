import { addDays, invoiceDates } from "@/lib/forecast"

export type InvoiceSchedule = {
  invoiceAnchorDate: string | null
  invoiceIntervalDays: number
  extraInvoiceDates: string[]
  skippedInvoiceDates: string[]
  endDate: string | null
}

const SEARCH_DAYS = 400

/** The first invoice date on or after the end date covers the last of the work. */
function lastInvoiceDate(p: InvoiceSchedule): string | null {
  if (!p.endDate) return null
  const span = Math.max(p.invoiceIntervalDays, 1)
  return invoiceDates(p, p.endDate, addDays(p.endDate, span))[0] ?? p.endDate
}

/** The project's invoice dates from `from` to `to`, on the forecast's calendar. */
function scheduledDates(p: InvoiceSchedule, from: string, to: string) {
  const last = lastInvoiceDate(p)
  return invoiceDates(p, from, to).filter((d) => !last || d <= last)
}

/** Whether `date` (a London date) is one of the project's invoice dates. */
export const isInvoiceDay = (p: InvoiceSchedule, date: string) =>
  scheduledDates(p, date, date).length > 0

/** The first invoice date on or after `today`, or null when none is coming. */
export const nextInvoiceDate = (p: InvoiceSchedule, today: string) =>
  scheduledDates(p, today, addDays(today, SEARCH_DAYS))[0] ?? null
