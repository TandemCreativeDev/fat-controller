import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

import { formatDay } from "@/lib/format"
import type { InvoicingPage, InvoicingRun } from "@/lib/invoicing-store"

const run = (over: Partial<InvoicingRun>): InvoicingRun => ({
  id: "11111111-1111-4111-8111-111111111111",
  createdAt: "2026-03-10T09:00:00.000Z",
  projectId: "22222222-2222-4222-8222-222222222222",
  projectName: "Example Build",
  invoiceNumber: "99-901-I01",
  totalGbp: "400.00",
  source: "manual",
  status: "tagged",
  releasedBecause: null,
  error: null,
  untaggedEntries: 0,
  runningTimers: [],
  ...over,
})

const render = async (tab: string) => {
  const { default: InvoicesPage } = await import("@/app/(app)/invoices/page")
  const el = await InvoicesPage({ searchParams: Promise.resolve({ tab }) })
  return renderToStaticMarkup(createElement(() => el))
}

const PROJECT = "22222222-2222-4222-8222-222222222222"
const option = (
  direction: "nearest" | "up" | "down",
  totalDays: string,
  totalGbp: string,
  roundingDays: string
) => ({ direction, totalDays, totalGbp, roundingDays })

const page: InvoicingPage = {
  today: "2026-03-10",
  projects: [
    {
      projectId: PROJECT,
      nextInvoiceDate: "2026-03-14",
      missed: {
        invoiceDate: "2026-03-09",
        reason: "Solidtime has not synced since the invoice date.",
      },
      preview: {
        projectId: PROJECT,
        projectName: "Example Build",
        code: "99-901",
        contactId: null,
        itemCode: "DAY",
        itemSource: "project",
        window: {
          from: "2026-03-01T00:00:00.000Z",
          to: "2026-03-10T12:00:00.000Z",
        },
        invoiceDate: "2026-03-10",
        dueDate: "2026-04-09",
        invoiceNumber: "99-901-I05",
        direction: "nearest",
        lines: [
          {
            description: "Example Build",
            seconds: 28800,
            days: "1.0000",
            unitPriceGbp: "400.00",
            totalGbp: "400.00",
          },
        ],
        totalDays: "1.0000",
        exactDays: "1.0667",
        roundings: [
          option("nearest", "1.0000", "400.00", "0.0667"),
          option("up", "1.2500", "500.00", "-0.1833"),
          option("down", "1.0000", "400.00", "0.0667"),
        ],
        totalGbp: "400.00",
        solidtimeTotalGbp: null,
        differenceGbp: null,
        entryCount: 1,
        carriedOver: 0,
        warnings: [],
        problems: [],
        fingerprint: "f",
      },
      until: "2026-03-10T12:00:00.000Z",
      roundingBalanceDays: "0.0667",
      balanceAfterDays: { nearest: "0.1334", up: "-0.1166", down: "0.1334" },
      suggested: "up",
    },
  ],
  runs: [
    run({ status: "released", releasedBecause: "deleted" }),
    run({
      id: "33333333-3333-4333-8333-333333333333",
      invoiceNumber: "99-901-I02",
      status: "released",
      releasedBecause: "voided",
      untaggedEntries: 2,
    }),
    run({
      id: "44444444-4444-4444-8444-444444444444",
      invoiceNumber: "99-901-I03",
    }),
  ],
  pastInvoices: [
    {
      projectId: "22222222-2222-4222-8222-222222222222",
      code: "99-901",
      name: "Example Build",
      roundingBalanceDays: "0.0000",
      invoices: [
        {
          invoiceId: "55555555-5555-4555-8555-555555555555",
          number: "99-901-I04",
          invoiceDate: "2026-03-09",
          status: "AUTHORISED",
          outcome: "matched",
          pattern: "arrears",
          reason: null,
          invoicedDays: "3",
          trackedDays: "3",
          exactDays: "3.1000",
          roundingDays: null,
          decision: null,
          recorded: false,
          heldBy: "99-901-I01",
        },
      ],
    },
  ],
}

vi.mock("@/lib/session", () => ({ requireDirector: async () => ({}) }))
vi.mock("@/lib/invoicing-store", () => ({ getInvoicing: async () => page }))
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }))

describe("the Invoices page", () => {
  it("says why a released run was released, and offers a retry only while its tag is on", async () => {
    const html = await render("runs")

    expect(html).toContain("Released: deleted in Xero")
    expect(html).toContain("Released: voided in Xero")
    expect(html).toContain("Draft created, tagged")
    expect(html.match(/Retry tags/g)).toHaveLength(1)
  })

  it("offers each way of rounding the draft, with the suggested one chosen", async () => {
    const html = await render("draft")

    const radios = html.match(/<input[^>]*name="direction"[^>]*>/g) ?? []
    expect(radios.map((i) => /value="(\w+)"/.exec(i)?.[1])).toEqual([
      "nearest",
      "up",
      "down",
    ])
    expect(radios.filter((i) => /checked/.test(i))).toEqual([
      expect.stringContaining('value="up"'),
    ])
    expect(html.match(/Suggested/g)).toHaveLength(1)
  })

  it("says when a due invoice was not created, and why", async () => {
    const html = await render("draft")

    expect(html).toContain(`Due ${formatDay("2026-03-09")}, not created`)
    expect(html).toContain("Solidtime has not synced since the invoice date.")
  })

  it("does not show Matched for an invoice whose entries another run holds", async () => {
    const html = await render("past")

    expect(html).toContain("Not recorded")
    expect(html).toContain("its time is already on 99-901-I01 in the ledger")
    expect(html).not.toContain(">Matched<")
  })
})
