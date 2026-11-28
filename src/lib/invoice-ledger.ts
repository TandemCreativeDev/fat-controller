import "server-only"

import { randomUUID } from "node:crypto"

import { eq, sql } from "drizzle-orm"

import { db } from "@/db"
import { invoiceRun, invoiceRunEntry, syncLock } from "@/db/schema"
import { retagRun } from "@/lib/solidtime/tags"
import { listInvoicesByReference } from "@/lib/xero/invoices"

const LEASE_MINUTES = 5

const isLive = (status: string) => status !== "DELETED" && status !== "VOIDED"

/**
 * Run `work` holding the `invoice` lease, so only one create or reconcile
 * writes the ledger at a time. Null when another holds it.
 */
export async function withInvoiceLease<T>(
  work: () => Promise<T>
): Promise<{ value: T } | null> {
  const token = randomUUID()
  const [held] = await db
    .insert(syncLock)
    .values({
      id: "invoice",
      token,
      lockedUntil: sql`now() + ${LEASE_MINUTES} * interval '1 minute'`,
    })
    .onConflictDoUpdate({
      target: syncLock.id,
      set: {
        token,
        lockedUntil: sql`now() + ${LEASE_MINUTES} * interval '1 minute'`,
      },
      setWhere: sql`${syncLock.lockedUntil} < now()`,
    })
    .returning({ id: syncLock.id })
  if (!held) return null
  try {
    return { value: await work() }
  } finally {
    await db
      .update(syncLock)
      .set({ lockedUntil: sql`now()` })
      .where(eq(syncLock.token, token))
  }
}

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

/** A pending run's invoice exists in Xero or it doesn't: look it up by the run id it was sent as, and tag a found one's entries. */
export async function settlePendingRuns() {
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
      await retagRun(run.id).catch(() => undefined)
    } else
      await markFailed(
        run.id,
        "Left pending, and no invoice with this reference exists in Xero."
      )
  }
}
