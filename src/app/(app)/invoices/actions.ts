"use server"

import { eq } from "drizzle-orm"
import { revalidatePath } from "next/cache"
import { z } from "zod"

import type { FormState } from "@/components/action-form"
import { db } from "@/db"
import { invoiceRun } from "@/db/schema"
import { createInvoice } from "@/lib/invoice-store"
import { withInvoiceLease } from "@/lib/invoice-lease"
import {
  clearReconcileDecision,
  saveReconcileDecision,
} from "@/lib/reconcile-store"
import { requireDirector } from "@/lib/session"
import {
  retagRunLocked,
  TAG_GONE,
  untagReleasedRunLocked,
} from "@/lib/solidtime/tags"
import { firstError } from "@/lib/form"
import { formatDays } from "@/lib/format"
import { ROUNDING_DIRECTIONS } from "@/lib/invoice"

const refresh = () => revalidatePath("/invoices")

const createForm = z.object({
  projectId: z.uuid(),
  until: z.iso.datetime(),
  fingerprint: z.string().min(1),
  direction: z.enum(ROUNDING_DIRECTIONS).default("nearest"),
})

/** Create the draft invoice the page previewed, if it is still what Xero would get. */
export async function createDraftInvoice(
  _prev: FormState,
  data: FormData
): Promise<FormState> {
  const director = await requireDirector()
  const parsed = createForm.safeParse(Object.fromEntries(data))
  if (!parsed.success) return { ok: false, message: firstError(parsed.error) }
  const { projectId, until, fingerprint, direction } = parsed.data
  const result = await createInvoice(
    projectId,
    new Date(until),
    fingerprint,
    { source: "manual", userId: director.id },
    direction
  )
  refresh()
  if (!result.ok)
    return {
      ok: false,
      message: `Nothing was created. ${result.message} The page now shows the latest preview.`,
    }
  const { tagging } = result
  const untagged = tagging.failed
    ? ` ${tagging.failed} time ${tagging.failed === 1 ? "entry was" : "entries were"} not tagged in Solidtime: use Retry tags.`
    : ""
  return {
    ok: true,
    message: `Draft ${result.invoiceNumber} created in Xero. Review and send it there.${untagged}`,
  }
}

/** Tag the entries of a run that Solidtime has not confirmed yet. */
export async function retryTags(
  _prev: FormState,
  data: FormData
): Promise<FormState> {
  await requireDirector()
  const parsed = z.uuid().safeParse(data.get("runId"))
  if (!parsed.success) return { ok: false, message: "That run does not exist." }
  let outcome
  try {
    const leased = await withInvoiceLease(async () => {
      const [run] = await db
        .select({ status: invoiceRun.status })
        .from(invoiceRun)
        .where(eq(invoiceRun.id, parsed.data))
      return run?.status === "released"
        ? {
            kind: "untag" as const,
            untag: await untagReleasedRunLocked(parsed.data),
          }
        : { kind: "retag" as const, retag: await retagRunLocked(parsed.data) }
    })
    if (!leased) throw new Error("Another invoice is being created or tagged.")
    outcome = leased.value
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : "Could not tag the run.",
    }
  }
  refresh()
  if (outcome.kind === "untag") {
    const { untag } = outcome
    if (untag.tagGone) return { ok: true, message: TAG_GONE }
    return {
      ok: untag.failed === 0,
      message:
        untag.failed === 0
          ? `Removed the tag from ${untag.removed} time ${untag.removed === 1 ? "entry" : "entries"}.`
          : `Removed it from ${untag.removed}, and ${untag.failed} could not be cleared. Try again later.`,
    }
  }
  const result = outcome.retag
  if (result.disabled)
    return { ok: true, message: "This project does not tag its entries." }
  return {
    ok: result.failed === 0,
    message:
      result.failed === 0
        ? `Tagged ${result.tagged} time ${result.tagged === 1 ? "entry" : "entries"}.`
        : `Tagged ${result.tagged}, and ${result.failed} could not be tagged. Try again later.`,
  }
}

const resolveForm = z.discriminatedUnion("kind", [
  z.object({
    invoiceId: z.uuid(),
    kind: z.literal("window"),
    from: z.iso.date("Enter the first day of the window"),
    to: z.iso.date("Enter the last day of the window"),
  }),
  z.object({ invoiceId: z.uuid(), kind: z.literal("lump_sum") }),
  z.object({ invoiceId: z.uuid(), kind: z.literal("skip") }),
])

/** Settle a flagged past invoice, then re-run the reconcile it changes. */
export async function resolvePastInvoice(
  _prev: FormState,
  data: FormData
): Promise<FormState> {
  const director = await requireDirector()
  const { force, ...fields } = Object.fromEntries(data)
  const parsed = resolveForm.safeParse(fields)
  if (!parsed.success) return { ok: false, message: firstError(parsed.error) }
  const { invoiceId, ...answer } = parsed.data
  let saved
  try {
    saved = await saveReconcileDecision(invoiceId, answer, director.id, {
      force: force === "on",
    })
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : "Could not save that.",
    }
  }
  if (saved.status === "mismatch")
    return {
      ok: false,
      message: `Not saved: those dates hold ${formatDays(saved.tracked)} tracked days, but the invoice bills ${formatDays(saved.invoiced)}. Check the dates, or tick Accept anyway.`,
    }
  refresh()
  return saved.status === "busy"
    ? {
        ok: false,
        message:
          "Saved, but an invoice is being created, so the ledger will catch up on the next sync.",
      }
    : { ok: true, message: "Settled." }
}

/** Forget a director's answer, so the invoice is matched automatically again. */
export async function undoPastInvoice(
  _prev: FormState,
  data: FormData
): Promise<FormState> {
  await requireDirector()
  const parsed = z.uuid().safeParse(data.get("invoiceId"))
  if (!parsed.success)
    return { ok: false, message: "That invoice does not exist." }
  const result = await clearReconcileDecision(parsed.data)
  refresh()
  return result.status === "busy"
    ? { ok: false, message: "An invoice is being created. Try again shortly." }
    : { ok: true, message: "Undone: it is matched automatically again." }
}
