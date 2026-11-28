import "server-only"

import { randomUUID } from "node:crypto"

import { eq, sql } from "drizzle-orm"

import { db } from "@/db"
import { syncLock } from "@/db/schema"

const LEASE_MINUTES = 5

/**
 * Run `fn` holding the `invoice` lease, so only one create, reconcile or retag
 * writes the ledger at a time. Null, without running it, when another holds it.
 */
export async function withInvoiceLease<T>(
  fn: () => Promise<T>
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
    return { value: await fn() }
  } finally {
    await db
      .update(syncLock)
      .set({ lockedUntil: sql`now()` })
      .where(eq(syncLock.token, token))
  }
}
