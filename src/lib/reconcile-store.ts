import "server-only"

import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm"
import Decimal from "decimal.js"

import { db } from "@/db"
import {
  invoiceRun,
  invoiceRunEntry,
  project,
  projectSolidtime,
  reconcileDecision,
  solidtimeTag,
  solidtimeTimeEntry,
  xeroInvoice,
  xeroInvoiceLine,
  xeroItem,
} from "@/db/schema"
import { settlePendingRuns, withInvoiceLease } from "@/lib/invoice-ledger"
import { numberPrefix } from "@/lib/invoice"
import {
  billsTime,
  decisionSchema,
  numberTag,
  reconcileDecided,
  type Decision,
  type ReconcileEntry,
  type ReconcileInvoice,
  type ReconcileResult,
} from "@/lib/reconcile"
import { getSettings } from "@/lib/settings-store"

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

export type ReconcileRow = ReconcileResult & {
  status: string
  invoiceDate: string
  /** Whether the ledger holds a run for the invoice, made by the app or by a reconcile. */
  recorded: boolean
  /** The number of the run that already holds the entries this invoice matched, which is why it is not recorded. */
  heldBy: string | null
}

export type ProjectReconcile = {
  projectId: string
  code: string
  name: string
  rows: ReconcileRow[]
}

type InvoiceFacts = {
  status: string
  date: string
  subTotal: string | null
  dueDate: string | null
}

type Loaded = {
  projectId: string
  code: string
  name: string
  results: ReconcileResult[]
  facts: Map<string, InvoiceFacts>
  entries: Map<string, number>
  decisions: { invoiceId: string; decidedAt: Date }[]
  reconciledRuns: {
    id: string
    invoiceId: string | null
    number: string | null
    cutoffAt: Date
    createdAt: Date
    entryIds: Set<string>
  }[]
  /** Entries tagged with an invoice number of the code, raised or not: that number, upper case. */
  taggedTo: Map<string, string>
  /** Time entries each matched or resolved, unrecorded invoice wants, held by another run: the number of that run. */
  heldBy: Map<string, string>
  recordedIds: Set<string>
  /** The upper-cased invoice number each run holds, by run id. */
  runNumbers: Map<string, string>
}

const EPOCH = new Date(0)

async function loadProject(
  proj: { id: string; code: string; name: string },
  shared: {
    hoursPerDay: string
    rounding: string
    split: "single" | "member"
    itemCode: string | null
    catalogue: { code: string; name: string | null }[]
    ledgerEntryIds: Set<string>
    decisions: Map<string, Decision & { decidedAt: Date }>
    tagNames: Map<string, string>
  }
): Promise<Loaded | null> {
  const maps = await db
    .select({
      id: projectSolidtime.solidtimeProjectId,
      prepaid: projectSolidtime.prepaid,
    })
    .from(projectSolidtime)
    .where(eq(projectSolidtime.projectId, proj.id))
  const solidtimeIds = maps.map((m) => m.id)
  const prepaid = new Set(maps.filter((m) => m.prepaid).map((m) => m.id))
  if (solidtimeIds.length === 0) return null

  const [invoices, entryRows, runs, released] = await Promise.all([
    db
      .select({
        id: xeroInvoice.invoiceId,
        number: xeroInvoice.invoiceNumber,
        status: xeroInvoice.status,
        date: xeroInvoice.date,
        sentAt: xeroInvoice.sentAt,
        subTotal: xeroInvoice.subTotal,
        dueDate: xeroInvoice.dueDate,
      })
      .from(xeroInvoice)
      .where(
        and(
          eq(xeroInvoice.type, "ACCREC"),
          sql`starts_with(upper(${xeroInvoice.invoiceNumber}), ${numberPrefix(proj.code).toUpperCase()})`
        )
      ),
    db
      .select({
        id: solidtimeTimeEntry.id,
        userId: solidtimeTimeEntry.userId,
        start: solidtimeTimeEntry.start,
        seconds: solidtimeTimeEntry.durationSeconds,
        billable: solidtimeTimeEntry.billable,
        projectId: solidtimeTimeEntry.projectId,
        tagIds: sql<
          string[]
        >`coalesce(${solidtimeTimeEntry.raw}->'tags', '[]'::jsonb)`,
      })
      .from(solidtimeTimeEntry)
      .where(
        and(
          inArray(solidtimeTimeEntry.projectId, solidtimeIds),
          isNotNull(solidtimeTimeEntry.end)
        )
      ),
    db
      .select({
        id: invoiceRun.id,
        source: invoiceRun.source,
        status: invoiceRun.status,
        invoiceId: invoiceRun.xeroInvoiceId,
        number: invoiceRun.xeroInvoiceNumber,
        cutoffAt: invoiceRun.cutoffAt,
        createdAt: invoiceRun.createdAt,
      })
      .from(invoiceRun)
      .where(
        and(
          eq(invoiceRun.projectId, proj.id),
          inArray(invoiceRun.status, ["pending", "created", "tagged"])
        )
      ),
    // A released run keeps its number, so the unique key still holds it.
    db
      .select({
        id: invoiceRun.id,
        invoiceId: invoiceRun.xeroInvoiceId,
        number: invoiceRun.xeroInvoiceNumber,
      })
      .from(invoiceRun)
      .where(
        and(
          eq(invoiceRun.projectId, proj.id),
          eq(invoiceRun.status, "released")
        )
      ),
  ])
  const lines = invoices.length
    ? await db
        .select({
          invoiceId: xeroInvoiceLine.invoiceId,
          itemCode: xeroInvoiceLine.itemCode,
          description: xeroInvoiceLine.description,
          quantity: xeroInvoiceLine.quantity,
        })
        .from(xeroInvoiceLine)
        .where(
          inArray(
            xeroInvoiceLine.invoiceId,
            invoices.map((i) => i.id)
          )
        )
    : []

  const appRuns = runs.filter(
    (r) => r.source !== "reconciled" && r.invoiceId !== null
  )
  const appEntries = appRuns.length
    ? await db
        .select({
          runId: invoiceRunEntry.runId,
          entryId: invoiceRunEntry.timeEntryId,
          seconds: invoiceRunEntry.durationSeconds,
        })
        .from(invoiceRunEntry)
        .where(
          inArray(
            invoiceRunEntry.runId,
            appRuns.map((r) => r.id)
          )
        )
    : []
  const linesOf = (invoiceId: string) =>
    lines
      .filter((l) => l.invoiceId === invoiceId)
      .map((l) => ({
        itemCode: l.itemCode,
        description: l.description,
        days: l.quantity,
      }))
  const appInvoiceIds = new Set(appRuns.map((r) => r.invoiceId))
  const reconcileInvoices: ReconcileInvoice[] = [
    ...invoices
      .filter((i) => i.number && !appInvoiceIds.has(i.id))
      .map((i) => ({
        id: i.id,
        number: i.number!,
        status: i.status,
        date: i.date ?? "1970-01-01",
        sentAt: i.sentAt,
        lines: linesOf(i.id),
      })),
    ...appRuns.map((r) => ({
      id: r.invoiceId!,
      number: r.number ?? r.invoiceId!,
      status: "AUTHORISED",
      date: "1970-01-01",
      sentAt: null,
      recordedCutoff: r.cutoffAt,
      recordedSeconds: new Map(
        appEntries
          .filter((e) => e.runId === r.id)
          .map((e) => [e.entryId, e.seconds])
      ),
      lines: linesOf(r.invoiceId!),
    })),
  ]
  const isNumber = numberTag(
    invoices.flatMap((i) => (i.number ? [i.number] : [])),
    numberPrefix(proj.code)
  )
  const entries: ReconcileEntry[] = entryRows
    .filter((e) => e.seconds > 0)
    .map((e) => ({
      id: e.id,
      userId: e.userId,
      start: e.start,
      seconds: e.seconds,
      billable: e.billable,
      tags: e.tagIds.flatMap((id) => shared.tagNames.get(id) ?? []),
      prepaid: e.projectId !== null && prepaid.has(e.projectId),
    }))

  // `xero_invoice_number` is unique, so an invoice reusing a number the ledger holds for another invoice can never be recorded.
  const numberHolder = new Map(
    [...runs, ...released]
      .filter((r) => r.number && r.invoiceId)
      .map((r) => [r.number!.toUpperCase(), r.invoiceId!])
  )
  const decided = reconcileDecided(
    {
      project: {
        itemCode: shared.itemCode,
        hoursPerDay: shared.hoursPerDay,
        rounding: shared.rounding,
        split: shared.split,
      },
      invoices: reconcileInvoices,
      entries,
      ledgerEntryIds: shared.ledgerEntryIds,
      catalogue: shared.catalogue,
      numberPrefix: numberPrefix(proj.code),
    },
    shared.decisions
  )
  const sharing = new Map<string, number>()
  for (const r of decided)
    if (r.outcome !== "recorded" && r.outcome !== "skipped")
      sharing.set(
        r.number.toUpperCase(),
        (sharing.get(r.number.toUpperCase()) ?? 0) + 1
      )
  const results = decided.map((r): ReconcileResult => {
    if (r.outcome !== "matched" && r.outcome !== "resolved") return r
    const upper = r.number.toUpperCase()
    const holder = numberHolder.get(upper)
    const reason =
      holder && holder !== r.invoiceId
        ? "number already in the ledger for another invoice"
        : sharing.get(upper)! > 1
          ? "another invoice in Xero has the same number"
          : null
    return reason ? { ...r, outcome: "flagged", reason, entryIds: [] } : r
  })
  const unrecorded = results.filter(
    (r) =>
      (r.outcome === "matched" || r.outcome === "resolved") &&
      r.entryIds.length > 0 &&
      !runs.some((run) => run.invoiceId === r.invoiceId)
  )
  const held = unrecorded.length
    ? await db
        .select({
          entryId: invoiceRunEntry.timeEntryId,
          number: invoiceRun.xeroInvoiceNumber,
        })
        .from(invoiceRunEntry)
        .innerJoin(invoiceRun, eq(invoiceRun.id, invoiceRunEntry.runId))
        .where(
          inArray(
            invoiceRunEntry.timeEntryId,
            unrecorded.flatMap((r) => r.entryIds)
          )
        )
    : []
  const reconciled = runs.filter((r) => r.source === "reconciled")
  const recordedEntries = reconciled.length
    ? await db
        .select({
          runId: invoiceRunEntry.runId,
          entryId: invoiceRunEntry.timeEntryId,
        })
        .from(invoiceRunEntry)
        .where(
          inArray(
            invoiceRunEntry.runId,
            reconciled.map((r) => r.id)
          )
        )
    : []
  const heldBy = new Map<string, string>()
  for (const r of unrecorded) {
    const other = held.find((h) => r.entryIds.includes(h.entryId))
    if (other) heldBy.set(r.invoiceId, other.number ?? "another run")
  }
  return {
    projectId: proj.id,
    code: proj.code,
    name: proj.name,
    results,
    facts: new Map(
      invoices.map((i) => [
        i.id,
        {
          status: i.status,
          date: i.date ?? "",
          subTotal: i.subTotal,
          dueDate: i.dueDate,
        },
      ])
    ),
    entries: new Map(entries.map((e) => [e.id, e.seconds!])),
    taggedTo: new Map(
      entries.flatMap((e) => {
        const number = (e.tags ?? []).find(isNumber)?.toUpperCase()
        return number ? [[e.id, number] as const] : []
      })
    ),
    decisions: [...shared.decisions].map(([invoiceId, d]) => ({
      invoiceId,
      decidedAt: d.decidedAt,
    })),
    reconciledRuns: reconciled.map((r) => ({
      id: r.id,
      invoiceId: r.invoiceId,
      number: r.number,
      cutoffAt: r.cutoffAt,
      createdAt: r.createdAt,
      entryIds: new Set(
        recordedEntries.filter((e) => e.runId === r.id).map((e) => e.entryId)
      ),
    })),
    heldBy,
    recordedIds: new Set(
      runs.map((r) => r.invoiceId).filter((id): id is string => !!id)
    ),
    runNumbers: new Map(
      [...runs, ...released]
        .filter((r) => r.number)
        .map((r) => [r.id, r.number!.toUpperCase()])
    ),
  }
}

/** Every project's reconcile; `trying` answers one invoice as if that decision were saved. */
async function loadAll(
  projectId?: string,
  trying?: { invoiceId: string; decision: Decision }
): Promise<Loaded[]> {
  const settings = await getSettings()
  const [projects, catalogue, ledger, decisionRows, tags] = await Promise.all([
    db
      .select({
        id: project.id,
        code: project.code,
        name: project.name,
        itemCode: project.xeroItemCode,
        split: project.invoiceLineSplit,
      })
      .from(project)
      .where(
        and(
          eq(project.kind, "client"),
          isNotNull(project.code),
          projectId ? eq(project.id, projectId) : undefined
        )
      ),
    db.select({ code: xeroItem.code, name: xeroItem.name }).from(xeroItem),
    db
      .select({ id: invoiceRunEntry.timeEntryId })
      .from(invoiceRunEntry)
      .innerJoin(invoiceRun, eq(invoiceRun.id, invoiceRunEntry.runId))
      .where(ne(invoiceRun.source, "reconciled")),
    db.select().from(reconcileDecision),
    db
      .select({ id: solidtimeTag.id, name: solidtimeTag.name })
      .from(solidtimeTag),
  ])
  const tagNames = new Map(tags.map((t) => [t.id, t.name]))
  const decisions = new Map(
    decisionRows.map((d) => [
      d.xeroInvoiceId,
      {
        kind: d.kind,
        from: d.windowFrom,
        to: d.windowTo,
        decidedAt: d.decidedAt,
      },
    ])
  )
  if (trying)
    decisions.set(trying.invoiceId, {
      ...trying.decision,
      decidedAt: new Date(),
    })
  const loaded: Loaded[] = []
  for (const p of projects) {
    const one = await loadProject(
      { id: p.id, code: p.code!, name: p.name },
      {
        hoursPerDay: String(settings.hours_per_day),
        rounding: String(settings.invoice_day_rounding),
        split: p.split,
        itemCode: p.itemCode,
        catalogue,
        ledgerEntryIds: new Set(ledger.map((l) => l.id)),
        decisions,
        tagNames,
      }
    )
    if (one) loaded.push(one)
  }
  return loaded
}

/** Every past invoice under each project's code, with how it reconciles. Reads only. */
export async function reconcileReport(
  projectId?: string
): Promise<ProjectReconcile[]> {
  return (await loadAll(projectId)).map((l) => ({
    projectId: l.projectId,
    code: l.code,
    name: l.name,
    rows: l.results.map((r) => ({
      ...r,
      status: l.facts.get(r.invoiceId)?.status ?? "AUTHORISED",
      invoiceDate: l.facts.get(r.invoiceId)?.date ?? "",
      recorded: l.recordedIds.has(r.invoiceId),
      heldBy: l.heldBy.get(r.invoiceId) ?? null,
    })),
  }))
}

/**
 * Whether the run holds an entry tagged for another invoice, or misses one
 * tagged for its own. A skipped invoice takes no entries, its tagged ones included.
 */
function tagsMoved(
  run: Loaded["reconciledRuns"][number],
  taggedTo: Loaded["taggedTo"],
  skipped: boolean
): boolean {
  const own = run.number?.toUpperCase()
  for (const id of run.entryIds) {
    const to = taggedTo.get(id)
    if (to && to !== own) return true
  }
  if (skipped) return false
  for (const [id, to] of taggedTo)
    if (to === own && !run.entryIds.has(id)) return true
  return false
}

/**
 * The instant from which the recorded runs no longer match Xero or the tags:
 * over every run whose invoice no longer bills time (voided or deleted), whose
 * sent time has changed, or whose entries' invoice-number tags say otherwise,
 * the earliest of its cutoff and its invoice's sent time. Null when every run
 * still matches.
 */
function driftFrom(l: Loaded): number | null {
  const sentAt = new Map(l.results.map((r) => [r.invoiceId, r.sentAt]))
  const skipped = new Set(
    l.results.filter((r) => r.decision === "skip").map((r) => r.invoiceId)
  )
  const drifted = l.reconciledRuns.flatMap((run) => {
    const status = l.facts.get(run.invoiceId ?? "")?.status
    const sent = sentAt.get(run.invoiceId ?? "")
    if (status === undefined || !sent) return []
    if (
      billsTime(status) &&
      sent.getTime() === run.cutoffAt.getTime() &&
      !tagsMoved(run, l.taggedTo, skipped.has(run.invoiceId ?? ""))
    )
      return []
    return [Math.min(run.cutoffAt.getTime(), sent.getTime())]
  })
  return drifted.length ? Math.min(...drifted) : null
}

/**
 * Runs that are out of date. A decision made after a run was recorded makes
 * stale those of its invoice and every later one. An invoice voided or deleted
 * since, sent at another time, or whose entries' invoice-number tags now say
 * otherwise does the same from its cutoff on, since the windows that follow
 * start where it ends.
 */
function staleRunIds(l: Loaded): string[] {
  const order = new Map(l.results.map((r, i) => [r.invoiceId, i]))
  const drift = driftFrom(l)
  return l.reconciledRuns
    .filter((run) => {
      if (drift !== null && run.cutoffAt.getTime() >= drift) return true
      const at = order.get(run.invoiceId ?? "")
      return (
        at !== undefined &&
        l.decisions.some((d) => {
          const decided = order.get(d.invoiceId)
          return (
            decided !== undefined &&
            at >= decided &&
            run.createdAt < d.decidedAt
          )
        })
      )
    })
    .map((run) => run.id)
}

async function recordRuns(tx: Tx, l: Loaded, stale: Set<string>) {
  const recordedIds = new Set(l.recordedIds)
  for (const run of l.reconciledRuns)
    if (stale.has(run.id) && run.invoiceId) recordedIds.delete(run.invoiceId)
  // Never insert a number another run holds or this pass has used: the unique key would abort the reconcile.
  const used = new Set(
    [...l.runNumbers].filter(([id]) => !stale.has(id)).map(([, n]) => n)
  )
  const planned = l.results.filter((r) => {
    const upper = r.number.toUpperCase()
    if (
      (r.outcome !== "matched" && r.outcome !== "resolved") ||
      recordedIds.has(r.invoiceId) ||
      used.has(upper)
    )
      return false
    used.add(upper)
    return true
  })
  const wanted = planned.flatMap((r) => r.entryIds)
  const taken = new Set(
    wanted.length
      ? (
          await tx
            .select({ id: invoiceRunEntry.timeEntryId })
            .from(invoiceRunEntry)
            .where(inArray(invoiceRunEntry.timeEntryId, wanted))
        ).map((t) => t.id)
      : []
  )

  let recorded = 0
  for (const r of planned) {
    if (r.entryIds.some((id) => taken.has(id))) continue
    const facts = l.facts.get(r.invoiceId)!
    const to = r.windowTo
    const from =
      r.windowFrom && r.windowFrom < to
        ? r.windowFrom
        : r.windowFrom
          ? new Date(to.getTime() - 1)
          : EPOCH
    const [run] = await tx
      .insert(invoiceRun)
      .values({
        projectId: l.projectId,
        windowFrom: from,
        windowTo: to,
        cutoffAt: r.sentAt,
        status: "created",
        source: "reconciled",
        xeroInvoiceId: r.invoiceId,
        xeroInvoiceNumber: r.number,
        totalGbp: facts.subTotal ?? "0.00",
        dueDate: facts.dueDate,
      })
      .returning({ id: invoiceRun.id })
    if (r.entryIds.length)
      await tx.insert(invoiceRunEntry).values(
        r.entryIds.map((id) => ({
          runId: run.id,
          timeEntryId: id,
          durationSeconds: l.entries.get(id)!,
        }))
      )
    recorded++
  }
  return recorded
}

export type ApplyResult = { recorded: number; removed: number }

/**
 * Record each matched or resolved past invoice once as a `reconciled` run. A
 * decision made after a run was recorded deletes that invoice's run and those
 * of later invoices under the code, and they are rebuilt in the same
 * transaction. The caller holds the `invoice` lease.
 */
export async function applyReconcileLocked(): Promise<ApplyResult> {
  const total: ApplyResult = { recorded: 0, removed: 0 }
  for (const l of await loadAll()) {
    const stale = new Set(staleRunIds(l))
    await db.transaction(async (tx) => {
      if (stale.size)
        await tx
          .delete(invoiceRun)
          .where(
            and(
              inArray(invoiceRun.id, [...stale]),
              eq(invoiceRun.source, "reconciled")
            )
          )
      total.recorded += await recordRuns(tx, l, stale)
      total.removed += stale.size
    })
  }
  return total
}

/**
 * Start the past invoices again: forget every director's decision, delete
 * every `reconciled` run, and match and record them from the current time and
 * tags. Runs the app created stay, pending ones too: they settle on the next
 * sync or create, since this calls no Xero. Busy when a create or another
 * reconcile holds the `invoice` lease.
 */
export async function rebuildReconciled(): Promise<
  { status: "busy" } | ({ status: "done" } & ApplyResult)
> {
  const held = await withInvoiceLease(async () => {
    await db.delete(reconcileDecision)
    const removed = await db
      .delete(invoiceRun)
      .where(eq(invoiceRun.source, "reconciled"))
      .returning({ id: invoiceRun.id })
    const rebuilt = await applyReconcileLocked()
    return { ...rebuilt, removed: rebuilt.removed + removed.length }
  })
  return held ? { status: "done", ...held.value } : { status: "busy" }
}

/** Settle pending runs, then reconcile, under the `invoice` lease. Busy when a create or another reconcile holds it. */
export async function applyReconcile(): Promise<
  { status: "busy" } | ({ status: "done" } & ApplyResult)
> {
  const held = await withInvoiceLease(async () => {
    await settlePendingRuns()
    return applyReconcileLocked()
  })
  return held ? { status: "done", ...held.value } : { status: "busy" }
}

export type DecisionCheck =
  | { status: "mismatch"; invoiced: string; tracked: string }
  | Awaited<ReturnType<typeof applyReconcile>>

/**
 * Save a director's answer for an invoice, then rebuild what it changes. A
 * window whose tracked days differ from the invoiced days by more than the
 * rounding is refused, saving nothing, unless `force` accepts it anyway.
 */
export async function saveReconcileDecision(
  xeroInvoiceId: string,
  answer: unknown,
  userId: string,
  { force = false } = {}
): Promise<DecisionCheck> {
  const d = decisionSchema.parse(answer)
  if (d.kind === "window" && !force) {
    const settings = await getSettings()
    const result = (
      await loadAll(undefined, {
        invoiceId: xeroInvoiceId,
        decision: { kind: d.kind, from: d.from, to: d.to },
      })
    )
      .flatMap((l) => l.results)
      .find((r) => r.invoiceId === xeroInvoiceId)
    const figure = result?.figure
    if (
      figure &&
      new Decimal(figure.difference).abs().gt(settings.invoice_day_rounding)
    )
      return {
        status: "mismatch",
        invoiced: figure.invoiced,
        tracked: figure.tracked,
      }
  }
  const values = {
    kind: d.kind,
    windowFrom: d.kind === "window" ? d.from : null,
    windowTo: d.kind === "window" ? d.to : null,
    decidedBy: userId,
    decidedAt: sql`now()`,
  }
  await db
    .insert(reconcileDecision)
    .values({ xeroInvoiceId, ...values })
    .onConflictDoUpdate({
      target: reconcileDecision.xeroInvoiceId,
      set: values,
    })
  return applyReconcile()
}

/**
 * Remove a director's answer, so the invoice is matched automatically again,
 * and rebuild the reconciled runs of its project.
 */
export async function clearReconcileDecision(xeroInvoiceId: string) {
  const held = await withInvoiceLease(async () => {
    const [run] = await db
      .select({ projectId: invoiceRun.projectId })
      .from(invoiceRun)
      .where(eq(invoiceRun.xeroInvoiceId, xeroInvoiceId))
    await db
      .delete(reconcileDecision)
      .where(eq(reconcileDecision.xeroInvoiceId, xeroInvoiceId))
    if (run)
      await db
        .delete(invoiceRun)
        .where(
          and(
            eq(invoiceRun.projectId, run.projectId),
            eq(invoiceRun.source, "reconciled")
          )
        )
    return applyReconcileLocked()
  })
  return held
    ? { status: "done" as const, ...held.value }
    : { status: "busy" as const }
}
