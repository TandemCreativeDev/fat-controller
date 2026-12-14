"use server"

import { and, desc, eq, isNotNull } from "drizzle-orm"
import { revalidatePath } from "next/cache"

import type { FormState } from "@/components/action-form"
import { db } from "@/db"
import { syncCursor, syncRun, xeroConnection } from "@/db/schema"
import { rebuildReconciled } from "@/lib/reconcile-store"
import { requireDirector } from "@/lib/session"
import { solidtimeConfigured, syncSolidtime } from "@/lib/solidtime/sync"
import { runSync } from "@/lib/xero/sync"

export type SyncActionResult = {
  status: "done" | "partial" | "failed" | "busy" | "too-soon"
  message: string
}

const MANUAL_COOLDOWN_MS = 5 * 60_000

/**
 * Runs one ~45-second slice of the sync. The client calls again while the
 * result is "partial", which is how the first backfill gets through.
 */
export async function syncNow(): Promise<SyncActionResult> {
  await requireDirector()

  const midPass = await db
    .select({ r: syncCursor.resource })
    .from(syncCursor)
    .where(isNotNull(syncCursor.nextPage))
  if (midPass.length === 0) {
    const [last] = await db
      .select({ finishedAt: syncRun.finishedAt })
      .from(syncRun)
      .where(and(eq(syncRun.trigger, "manual"), isNotNull(syncRun.finishedAt)))
      .orderBy(desc(syncRun.finishedAt))
      .limit(1)
    if (
      last?.finishedAt &&
      Date.now() - last.finishedAt.getTime() < MANUAL_COOLDOWN_MS
    ) {
      return {
        status: "too-soon",
        message: "Synced in the last 5 minutes. Try again shortly.",
      }
    }
  }

  const result = await runSync("manual", 45_000)
  revalidatePath("/", "layout")
  if (result.status === "busy")
    return { status: "busy", message: "A sync is already running." }
  const rows = result.steps.reduce((n, s) => n + s.rows, 0)
  const errors = result.steps
    .filter((s) => s.error)
    .map((s) => `${s.resource}: ${s.error}`)
  if (result.status === "failed")
    return { status: "failed", message: errors.join("; ") }
  return {
    status: result.status,
    message:
      result.status === "done"
        ? `Up to date (${rows} records this run).`
        : `Synced ${rows} records so far…`,
  }
}

export async function disconnectXero() {
  await requireDirector()
  await db.delete(xeroConnection).where(eq(xeroConnection.id, "xero"))
  revalidatePath("/", "layout")
}

/**
 * Fetch every Solidtime entry again, then rebuild the runs recorded for past
 * invoices. For tags or time changed in Solidtime outside the rolling window
 * the daily sync fetches.
 */
export async function rebuildPastInvoices(): Promise<FormState> {
  await requireDirector()
  if (!solidtimeConfigured())
    return { ok: false, message: "Solidtime is not connected." }
  let result
  try {
    await syncSolidtime({ full: true })
    result = await rebuildReconciled()
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : "Could not rebuild.",
    }
  }
  revalidatePath("/invoices")
  revalidatePath("/settings")
  if (result.status === "busy")
    return {
      ok: false,
      message:
        "Time is synced, but an invoice is being created. Try again in a moment.",
    }
  return {
    ok: true,
    message: `Fetched all Solidtime time and rebuilt the past invoices: ${result.recorded} recorded.`,
  }
}
