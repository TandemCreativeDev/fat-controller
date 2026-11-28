import "server-only"

import { eq } from "drizzle-orm"

import { db } from "@/db"
import { invoiceRun, invoiceRunEntry } from "@/db/schema"
import { retagRunLocked } from "@/lib/solidtime/tags"
import { listInvoicesByNumberPrefix } from "@/lib/xero/invoices"

export { withInvoiceLease } from "@/lib/invoice-lease"

const isLive = (status: string) => status !== "DELETED" && status !== "VOIDED"

export async function markFailed(runId: string, error: string) {
  await db.transaction(async (tx) => {
    await tx
      .update(invoiceRun)
      .set({ status: "failed", error, xeroInvoiceNumber: null })
      .where(eq(invoiceRun.id, runId))
    await tx.delete(invoiceRunEntry).where(eq(invoiceRunEntry.runId, runId))
  })
}

export async function markCreated(
  runId: string,
  xeroId: string,
  number: string
) {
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

/** A pending run's invoice exists in Xero or it doesn't: look it up by the number it was sent with, and tag a found one's entries. */
export async function settlePendingRuns() {
  const pending = await db
    .select({ id: invoiceRun.id, number: invoiceRun.xeroInvoiceNumber })
    .from(invoiceRun)
    .where(eq(invoiceRun.status, "pending"))
  for (const run of pending) {
    const number = run.number!
    const live = (await listInvoicesByNumberPrefix(number)).find(
      (i) =>
        i.number?.toLowerCase() === number.toLowerCase() && isLive(i.status)
    )
    if (live) {
      await markCreated(run.id, live.id, live.number ?? number)
      await retagRunLocked(run.id).catch(() => undefined)
    } else
      await markFailed(
        run.id,
        "Left pending, and no invoice with this number exists in Xero."
      )
  }
}
