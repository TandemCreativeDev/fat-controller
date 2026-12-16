import "server-only"

import { and, eq, inArray, ne, sql } from "drizzle-orm"

import { db } from "@/db"
import {
  invoiceRun,
  invoiceRunEntry,
  invoiceRunReleasedEntry,
  xeroInvoice,
} from "@/db/schema"
import { withInvoiceLease } from "@/lib/invoice-ledger"
import { untagReleasedRunLocked } from "@/lib/solidtime/tags"

export type ReleaseResult =
  | { status: "busy" }
  | {
      status: "done"
      /** Runs released this time. */
      released: number
      /** Entries whose tag is still on after this pass. */
      untagFailed: number
      /** Deferrals dropped because another project billed the entry. */
      deferralsDropped: number
    }

/** An app-created run whose Xero invoice was deleted or voided billed nothing. */
async function runsToRelease() {
  return db
    .select({ id: invoiceRun.id })
    .from(invoiceRun)
    .innerJoin(xeroInvoice, eq(xeroInvoice.invoiceId, invoiceRun.xeroInvoiceId))
    .where(
      and(
        ne(invoiceRun.source, "reconciled"),
        inArray(invoiceRun.status, ["created", "tagged"]),
        inArray(sql`upper(${xeroInvoice.status})`, ["DELETED", "VOIDED"])
      )
    )
}

/**
 * Free the time of every app-created run whose invoice Xero has deleted or
 * voided: its entries leave the ledger, so the next invoice bills them, and
 * the run is kept as `released`. Then take the run's Solidtime tag off the
 * entries, retrying earlier failures. The caller holds the `invoice` lease.
 */
export async function releaseLocked(): Promise<
  Extract<ReleaseResult, { status: "done" }>
> {
  const gone = await runsToRelease()
  for (const { id } of gone)
    await db.transaction(async (tx) => {
      const entries = await tx
        .select({
          id: invoiceRunEntry.timeEntryId,
          tagged: sql<boolean>`${invoiceRunEntry.tagStatus} = 'tagged'`,
        })
        .from(invoiceRunEntry)
        .where(eq(invoiceRunEntry.runId, id))
      if (entries.length)
        await tx
          .insert(invoiceRunReleasedEntry)
          .values(
            entries.map((e) => ({
              runId: id,
              timeEntryId: e.id,
              untag: e.tagged,
            }))
          )
          .onConflictDoNothing()
      await tx.delete(invoiceRunEntry).where(eq(invoiceRunEntry.runId, id))
      await tx
        .update(invoiceRun)
        .set({ status: "released", error: null })
        .where(eq(invoiceRun.id, id))
    })

  const toUntag = await db
    .selectDistinct({ id: invoiceRunReleasedEntry.runId })
    .from(invoiceRunReleasedEntry)
    .where(eq(invoiceRunReleasedEntry.untag, true))
  let untagFailed = 0
  for (const { id } of toUntag)
    untagFailed += (await untagReleasedRunLocked(id)).failed

  const dropped = await db.execute(sql`
    delete from invoice_run_deferred_entry d
    using invoice_run r
    where r.id = d.run_id
      and exists (
        select 1 from invoice_run_entry e
        join invoice_run billed on billed.id = e.run_id
        where e.time_entry_id = d.time_entry_id
          and billed.project_id <> r.project_id
      )`)
  return {
    status: "done",
    released: gone.length,
    untagFailed,
    deferralsDropped: dropped.rowCount ?? 0,
  }
}

/** Release the runs of deleted or voided invoices under the `invoice` lease. Busy when a create or a reconcile holds it. */
export async function releaseDeletedInvoices(): Promise<ReleaseResult> {
  const held = await withInvoiceLease(releaseLocked)
  return held ? held.value : { status: "busy" }
}
