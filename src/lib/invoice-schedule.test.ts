import { describe, expect, it } from "vitest"

import { isInvoiceDay, nextInvoiceDate } from "@/lib/invoice-schedule"

const base = {
  invoiceAnchorDate: "2026-06-01",
  invoiceIntervalDays: 14,
  extraInvoiceDates: [],
  skippedInvoiceDates: [],
  endDate: null,
}

describe("isInvoiceDay", () => {
  it("is true on the anchor and every interval after it, and false between", () => {
    expect(isInvoiceDay(base, "2026-06-01")).toBe(true)
    expect(isInvoiceDay(base, "2026-06-15")).toBe(true)
    expect(isInvoiceDay(base, "2026-06-16")).toBe(false)
  })

  it("honours extra and skipped dates", () => {
    const p = {
      ...base,
      extraInvoiceDates: ["2026-06-10"],
      skippedInvoiceDates: ["2026-06-15"],
    }
    expect(isInvoiceDay(p, "2026-06-10")).toBe(true)
    expect(isInvoiceDay(p, "2026-06-15")).toBe(false)
  })

  it("stops after the first invoice date on or after the end date", () => {
    const p = { ...base, endDate: "2026-06-20" }
    expect(isInvoiceDay(p, "2026-06-29")).toBe(true)
    expect(isInvoiceDay(p, "2026-07-13")).toBe(false)
  })

  it("moves the last invoice date past a skipped one, as the forecast does", () => {
    const p = {
      ...base,
      endDate: "2026-06-20",
      skippedInvoiceDates: ["2026-06-29"],
    }
    expect(isInvoiceDay(p, "2026-07-13")).toBe(true)
    expect(isInvoiceDay(p, "2026-07-27")).toBe(false)
  })

  it("is false with no anchor", () => {
    expect(
      isInvoiceDay({ ...base, invoiceAnchorDate: null }, "2026-06-01")
    ).toBe(false)
  })
})

describe("nextInvoiceDate", () => {
  it("is today when today is an invoice date, else the next one", () => {
    expect(nextInvoiceDate(base, "2026-06-15")).toBe("2026-06-15")
    expect(nextInvoiceDate(base, "2026-06-16")).toBe("2026-06-29")
  })

  it("is null once the project has ended", () => {
    expect(
      nextInvoiceDate({ ...base, endDate: "2026-06-20" }, "2026-06-30")
    ).toBe(null)
  })
})
