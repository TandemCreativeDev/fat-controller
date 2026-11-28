import "server-only"

import { z } from "zod"

import { XeroApiError, xeroGet, xeroPost } from "./client"

/** The only place the app writes to Xero: one draft sales invoice. */

const noCount = () => {}

const invoiceSchema = z.looseObject({
  InvoiceID: z.string(),
  InvoiceNumber: z.string().nullish(),
  Reference: z.string().nullish(),
  Status: z.string(),
})

const invoicePageSchema = z.looseObject({
  Invoices: z.array(invoiceSchema),
  pagination: z.looseObject({ pageCount: z.number() }).nullish(),
})

export type LiveInvoice = {
  id: string
  number: string | null
  reference: string | null
  status: string
}

const toLive = (i: z.infer<typeof invoiceSchema>): LiveInvoice => ({
  id: i.InvoiceID,
  number: i.InvoiceNumber ?? null,
  reference: i.Reference ?? null,
  status: i.Status,
})

/** A client error proves Xero created nothing. */
export const isRejection = (err: unknown) =>
  err instanceof XeroApiError && err.status >= 400 && err.status < 500

const quoted = (s: string) => `"${s.replace(/"/g, "")}"`

/** Every invoice whose number starts with `prefix` in any case, whatever its status. */
export async function listInvoicesByNumberPrefix(
  prefix: string
): Promise<LiveInvoice[]> {
  const found: LiveInvoice[] = []
  for (let page = 1; ; page++) {
    const body = invoicePageSchema.parse(
      await xeroGet(
        "Invoices",
        {
          params: {
            where: `InvoiceNumber.ToUpper().StartsWith(${quoted(prefix.toUpperCase())})`,
            page,
          },
        },
        noCount
      )
    )
    found.push(...body.Invoices.map(toLive))
    if (page >= (body.pagination?.pageCount ?? 1)) return found
  }
}

/** Invoices carrying exactly this reference, deleted ones included. */
export async function listInvoicesByReference(
  reference: string
): Promise<LiveInvoice[]> {
  const body = invoicePageSchema.parse(
    await xeroGet(
      "Invoices",
      { params: { where: `Reference==${quoted(reference)}` } },
      noCount
    )
  )
  return body.Invoices.map(toLive)
}

const itemPageSchema = z.looseObject({
  Items: z.array(
    z.looseObject({
      Code: z.string(),
      IsSold: z.boolean().nullish(),
      SalesDetails: z
        .looseObject({
          UnitPrice: z.number().nullish(),
          TaxType: z.string().nullish(),
        })
        .nullish(),
    })
  ),
})

export type LiveItem = {
  code: string
  isSold: boolean
  unitPrice: number | null
  taxType: string | null
}

/** One item as Xero has it now, or null when it no longer exists. */
export async function getItem(code: string): Promise<LiveItem | null> {
  let raw: unknown
  try {
    raw = await xeroGet(
      `Items/${encodeURIComponent(code)}`,
      { params: {} },
      noCount
    )
  } catch (err) {
    if (err instanceof XeroApiError && err.status === 404) return null
    throw err
  }
  const item = itemPageSchema.parse(raw).Items[0]
  if (!item) return null
  return {
    code: item.Code,
    isSold: item.IsSold ?? false,
    unitPrice: item.SalesDetails?.UnitPrice ?? null,
    taxType: item.SalesDetails?.TaxType ?? null,
  }
}

export type DraftInvoice = {
  /** Sent as `Reference` and as the `Idempotency-Key`. */
  runId: string
  contactId: string
  number: string
  date: string
  dueDate: string
  lines: {
    itemCode: string
    description: string
    quantity: string
    unitAmount: string
    lineAmount: string
    taxType: string
  }[]
}

/** Money and quantities are decimal strings until this point; JSON carries them as exact numbers. */
const asNumber = (decimal: string) => Number(decimal)

/**
 * Create a draft sales invoice. The body never carries a `Status`, so Xero
 * stores a draft; the run id as `Idempotency-Key` makes a retry harmless.
 */
export async function postDraftInvoice(
  inv: DraftInvoice
): Promise<LiveInvoice> {
  const body = {
    Type: "ACCREC",
    Contact: { ContactID: inv.contactId },
    InvoiceNumber: inv.number,
    Date: inv.date,
    DueDate: inv.dueDate,
    Reference: inv.runId,
    LineAmountTypes: "Exclusive",
    LineItems: inv.lines.map((l) => ({
      ItemCode: l.itemCode,
      Description: l.description,
      Quantity: asNumber(l.quantity),
      UnitAmount: asNumber(l.unitAmount),
      LineAmount: asNumber(l.lineAmount),
      TaxType: l.taxType,
    })),
  }
  const res = invoicePageSchema.parse(
    await xeroPost("Invoices", body, { "Idempotency-Key": inv.runId })
  )
  if (res.Invoices.length !== 1)
    throw new Error(
      `Xero returned ${res.Invoices.length} invoices for run ${inv.runId}, expected 1`
    )
  return toLive(res.Invoices[0])
}
