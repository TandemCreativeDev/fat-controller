import "server-only"

import { and, eq, inArray, ne } from "drizzle-orm"
import { z } from "zod"

import { db } from "@/db"
import {
  invoiceRun,
  invoiceRunDeferredEntry,
  invoiceRunEntry,
  invoiceRunReleasedEntry,
  project,
  projectSolidtime,
  solidtimeTimeEntry,
} from "@/db/schema"
import { env } from "@/env"
import { londonDate } from "@/lib/forecast"
import { renderTagName } from "@/lib/invoice"
import { withInvoiceLease } from "@/lib/invoice-lease"
import { solidtimeInstant } from "./records"
import { apiBase, solidtimeConfigured, solidtimeHeaders } from "./sync"

/** The only writes to Solidtime: tagging the time entries an invoice billed. */

const PAGE_SIZE = 500

const tagSchema = z.looseObject({ id: z.string(), name: z.string() })
const tagPageSchema = z.object({
  data: z.array(tagSchema),
  meta: z.looseObject({ last_page: z.number().nullish() }).nullish(),
})
const entryTagsSchema = z.object({
  data: z.array(
    z.looseObject({ id: z.string(), tags: z.array(z.string()).nullish() })
  ),
  meta: z.looseObject({ total: z.number() }),
})
const bulkUpdateSchema = z.looseObject({
  success: z.array(z.string()).nullish(),
  error: z.array(z.string()).nullish(),
})

async function request<S extends z.ZodType>(
  method: "GET" | "POST" | "PATCH",
  path: string,
  schema: S,
  opts: { params?: URLSearchParams; body?: unknown } = {}
): Promise<z.infer<S>> {
  const url = new URL(
    `${apiBase()}/organizations/${env.SOLIDTIME_ORGANIZATION_ID}${path}`
  )
  opts.params?.forEach((v, k) => url.searchParams.append(k, v))
  const res = await fetch(url, {
    method,
    headers: {
      ...solidtimeHeaders(),
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    cache: "no-store",
  })
  if (!res.ok)
    throw new Error(`Solidtime ${method} ${path} failed: ${res.status}`)
  return schema.parse(await res.json())
}

async function listTags(): Promise<z.infer<typeof tagSchema>[]> {
  const tags: z.infer<typeof tagSchema>[] = []
  for (let page = 1; ; page++) {
    const body = await request("GET", "/tags", tagPageSchema, {
      params: new URLSearchParams({ page: String(page) }),
    })
    tags.push(...body.data)
    if (page >= (body.meta?.last_page ?? 1) || body.data.length === 0)
      return tags
  }
}

/**
 * The ids of every tag with this name, the first one first. A tag is made when
 * none exists; a refused create is followed by one more listing, since another
 * run may have made it first.
 */
async function resolveTag(name: string): Promise<string[]> {
  const named = (tags: { id: string; name: string }[]) =>
    tags.filter((t) => t.name === name).map((t) => t.id)
  const found = named(await listTags())
  if (found.length) return found
  try {
    const created = await request(
      "POST",
      "/tags",
      z.object({ data: tagSchema }),
      { body: { name } }
    )
    return [created.data.id]
  } catch (err) {
    const raced = named(await listTags())
    if (raced.length) return raced
    throw err
  }
}

/** The tags each entry in the window carries now, keyed by entry id. */
async function currentTags(
  solidtimeProjectIds: string[],
  from: Date,
  to: Date
): Promise<Map<string, string[]>> {
  const byId = new Map<string, string[]>()
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const params = new URLSearchParams({
      start: solidtimeInstant(from),
      end: solidtimeInstant(new Date(to.getTime() + 1000)),
      limit: String(PAGE_SIZE),
      offset: String(offset),
    })
    for (const id of solidtimeProjectIds) params.append("project_ids[]", id)
    const body = await request("GET", "/time-entries", entryTagsSchema, {
      params,
    })
    for (const e of body.data) byId.set(e.id, e.tags ?? [])
    if (offset + PAGE_SIZE >= body.meta.total || body.data.length === 0)
      return byId
  }
}

type Outcome = { timeEntryId: string; error: string | null }

/** `changes.tags` replaces an entry's whole tag list, so each PATCH carries one existing set. */
async function patchGroup(ids: string[], tags: string[]): Promise<Outcome[]> {
  try {
    const res = await request("PATCH", "/time-entries", bulkUpdateSchema, {
      body: { ids, changes: { tags } },
    })
    const refused = new Set(res.error ?? [])
    const done = new Set(res.success ?? [])
    return ids.map((id) => ({
      timeEntryId: id,
      error: refused.has(id)
        ? "Solidtime refused to update the entry"
        : done.has(id)
          ? null
          : "Solidtime did not confirm the update",
    }))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return ids.map((id) => ({ timeEntryId: id, error: message }))
  }
}

export type RetagResult = {
  tagged: number
  failed: number
  runTagged: boolean
  /** The project's tag template is empty, so nothing is tagged. */
  disabled: boolean
}

/** `tagIds` are every id that counts as the run's tag; the first is the one applied. */
async function tagOutcomes(
  pending: string[],
  tagIds: string[],
  solidtimeProjectIds: string[],
  window: { from: Date; to: Date }
): Promise<Outcome[]> {
  const current = await currentTags(solidtimeProjectIds, window.from, window.to)
  const outcomes: Outcome[] = []
  const groups = new Map<string, { ids: string[]; tags: string[] }>()
  for (const id of pending) {
    const tags = current.get(id)
    if (!tags) {
      outcomes.push({
        timeEntryId: id,
        error: "The entry is no longer in Solidtime",
      })
    } else if (tags.some((t) => tagIds.includes(t))) {
      outcomes.push({ timeEntryId: id, error: null })
    } else {
      const key = [...tags].sort().join("\0")
      const group = groups.get(key) ?? { ids: [], tags }
      group.ids.push(id)
      groups.set(key, group)
    }
  }
  for (const { ids, tags } of groups.values())
    outcomes.push(...(await patchGroup(ids, [...tags, tagIds[0]])))
  return outcomes
}

type TaggableRun = Pick<
  typeof invoiceRun.$inferSelect,
  "id" | "projectId" | "windowFrom" | "windowTo" | "tagName" | "tagId"
> & {
  number: (typeof invoiceRun.$inferSelect)["xeroInvoiceNumber"]
  template: (typeof project.$inferSelect)["invoiceTagTemplate"]
}

/**
 * Where to start listing the entries: Solidtime filters by an entry's start, and
 * an entry a previous run deferred for its running timer, or one an earlier
 * release freed, started before this run's window opened.
 */
async function listFrom(windowFrom: Date, pending: string[]): Promise<Date> {
  const [stored, deferred] = await Promise.all([
    db
      .select({ start: solidtimeTimeEntry.start })
      .from(solidtimeTimeEntry)
      .where(inArray(solidtimeTimeEntry.id, pending)),
    db
      .select({ start: invoiceRunDeferredEntry.startedAt })
      .from(invoiceRunDeferredEntry)
      .where(inArray(invoiceRunDeferredEntry.timeEntryId, pending)),
  ])
  const earliest = Math.min(
    ...[...stored, ...deferred].map((r) => r.start.getTime() - 1)
  )
  return new Date(Math.min(windowFrom.getTime(), earliest))
}

/** The run's tag: the one it stored when it first tagged, else what its project's template names now. */
const tagNameOf = (run: TaggableRun) =>
  run.tagName ??
  renderTagName(run.template, {
    start: londonDate(new Date(run.windowFrom.getTime() + 1)),
    end: londonDate(run.windowTo),
    number: run.number ?? "",
  })

/** The ids of the Solidtime tags that are the run's: its stored id, or any tag with its name. */
async function existingTagIds(run: TaggableRun, name: string) {
  return (await listTags())
    .filter((t) => t.id === run.tagId || t.name === name)
    .map((t) => t.id)
}

/**
 * Tag the entries, turning any failure into an error against each of them.
 * The tag applied is stored on the run, so later tags and removals find it
 * whatever the template says by then.
 */
async function tagPending(
  run: TaggableRun,
  pending: string[]
): Promise<Outcome[]> {
  try {
    if (!solidtimeConfigured()) throw new Error("Solidtime is not configured")
    const name = tagNameOf(run)
    const found = await existingTagIds(run, name)
    const tagIds = found.length ? found : await resolveTag(name)
    const applied =
      run.tagId && tagIds.includes(run.tagId) ? run.tagId : tagIds[0]
    if (run.tagId !== applied || run.tagName !== name)
      await db
        .update(invoiceRun)
        .set({ tagName: name, tagId: applied })
        .where(eq(invoiceRun.id, run.id))
    const maps = await db
      .select({ id: projectSolidtime.solidtimeProjectId })
      .from(projectSolidtime)
      .where(eq(projectSolidtime.projectId, run.projectId))
    return await tagOutcomes(
      pending,
      [applied, ...tagIds.filter((id) => id !== applied)],
      maps.map((m) => m.id),
      { from: await listFrom(run.windowFrom, pending), to: run.windowTo }
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return pending.map((id) => ({ timeEntryId: id, error: message }))
  }
}

/**
 * Tag the entries of a created run that don't carry its tag yet, leaving each
 * entry's other tags as they are. Solidtime failures are recorded against the
 * entries, never thrown: the tag is cosmetic and the invoice stands. The run
 * becomes `tagged` once every entry is. Holds the `invoice` lease, and throws
 * when an invoice is being created or tagged.
 */
export async function retagRun(runId: string): Promise<RetagResult> {
  const leased = await withInvoiceLease(() => retagRunLocked(runId))
  if (!leased) throw new Error("Another invoice is being created or tagged.")
  return leased.value
}

/** `retagRun` for a caller that already holds the `invoice` lease. */
export async function retagRunLocked(runId: string): Promise<RetagResult> {
  const [run] = await db
    .select({
      id: invoiceRun.id,
      status: invoiceRun.status,
      tagName: invoiceRun.tagName,
      tagId: invoiceRun.tagId,
      projectId: invoiceRun.projectId,
      number: invoiceRun.xeroInvoiceNumber,
      windowFrom: invoiceRun.windowFrom,
      windowTo: invoiceRun.windowTo,
      template: project.invoiceTagTemplate,
    })
    .from(invoiceRun)
    .innerJoin(project, eq(project.id, invoiceRun.projectId))
    .where(eq(invoiceRun.id, runId))
  if (!run) throw new Error(`No invoice run ${runId}`)
  if (run.status !== "created" && run.status !== "tagged")
    throw new Error(`Run ${runId} is ${run.status}: it has no invoice to tag`)

  const rows = await db
    .select({ id: invoiceRunEntry.timeEntryId })
    .from(invoiceRunEntry)
    .where(
      and(
        eq(invoiceRunEntry.runId, runId),
        ne(invoiceRunEntry.tagStatus, "tagged")
      )
    )
  const result: RetagResult = {
    tagged: 0,
    failed: 0,
    runTagged: run.status === "tagged",
    disabled: run.tagName === null && run.template === "",
  }
  if (result.disabled) return result

  const pending = rows.map((r) => r.id)
  const outcomes = pending.length ? await tagPending(run, pending) : []

  const where = (ids: string[]) =>
    and(
      eq(invoiceRunEntry.runId, runId),
      inArray(invoiceRunEntry.timeEntryId, ids)
    )
  const ok = outcomes.filter((o) => !o.error).map((o) => o.timeEntryId)
  if (ok.length)
    await db
      .update(invoiceRunEntry)
      .set({ tagStatus: "tagged", tagError: null })
      .where(where(ok))
  for (const o of outcomes.filter((o) => o.error))
    await db
      .update(invoiceRunEntry)
      .set({ tagStatus: "failed", tagError: o.error })
      .where(where([o.timeEntryId]))
  result.tagged = ok.length
  result.failed = outcomes.length - ok.length
  if (result.failed === 0) {
    await db
      .update(invoiceRun)
      .set({ status: "tagged" })
      .where(and(eq(invoiceRun.id, runId), eq(invoiceRun.status, "created")))
    result.runTagged = true
  }
  return result
}

/** The Solidtime projects to look in for the entries: the project's own, and wherever each entry sits now. */
async function untagProjectIds(projectId: string, entryIds: string[]) {
  const [mapped, current] = await Promise.all([
    db
      .select({ id: projectSolidtime.solidtimeProjectId })
      .from(projectSolidtime)
      .where(eq(projectSolidtime.projectId, projectId)),
    db
      .select({ id: solidtimeTimeEntry.projectId })
      .from(solidtimeTimeEntry)
      .where(inArray(solidtimeTimeEntry.id, entryIds)),
  ])
  return [
    ...new Set(
      [...mapped.map((m) => m.id), ...current.map((c) => c.id)].filter(
        (id): id is string => !!id
      )
    ),
  ]
}

export const TAG_GONE =
  "The tag no longer exists in Solidtime, so there was nothing to remove."

/**
 * Take the run's tag off each entry that carries it, leaving every other tag
 * as it is. Never creates a tag. `gone` when the tag was deleted in
 * Solidtime: nothing is left to remove.
 */
async function untagOutcomes(
  run: TaggableRun,
  pending: string[]
): Promise<{ outcomes: Outcome[]; gone: boolean }> {
  try {
    if (!solidtimeConfigured()) throw new Error("Solidtime is not configured")
    const tagIds = await existingTagIds(run, tagNameOf(run))
    if (tagIds.length === 0)
      return {
        outcomes: pending.map((id) => ({ timeEntryId: id, error: null })),
        gone: true,
      }
    const rebilled = new Set(
      (
        await db
          .select({ id: invoiceRunEntry.timeEntryId })
          .from(invoiceRunEntry)
          .innerJoin(invoiceRun, eq(invoiceRun.id, invoiceRunEntry.runId))
          .where(
            and(
              inArray(invoiceRunEntry.timeEntryId, pending),
              inArray(invoiceRun.tagId, tagIds),
              ne(invoiceRun.status, "released")
            )
          )
      ).map((r) => r.id)
    )
    const current = await currentTags(
      await untagProjectIds(run.projectId, pending),
      await listFrom(run.windowFrom, pending),
      run.windowTo
    )
    const outcomes: Outcome[] = []
    const groups = new Map<string, { ids: string[]; tags: string[] }>()
    for (const id of pending) {
      const tags = current.get(id)
      // Gone from Solidtime, already clear, or billed again under the same tag: nothing to untag.
      if (!tags || !tags.some((t) => tagIds.includes(t)) || rebilled.has(id)) {
        outcomes.push({ timeEntryId: id, error: null })
        continue
      }
      const kept = tags.filter((t) => !tagIds.includes(t))
      const key = [...kept].sort().join("\0")
      const group = groups.get(key) ?? { ids: [], tags: kept }
      group.ids.push(id)
      groups.set(key, group)
    }
    for (const { ids, tags } of groups.values())
      outcomes.push(...(await patchGroup(ids, tags)))
    return { outcomes, gone: false }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      outcomes: pending.map((id) => ({ timeEntryId: id, error: message })),
      gone: false,
    }
  }
}

export type UntagResult = {
  removed: number
  failed: number
  /** The tag was deleted in Solidtime, so the entries count as untagged. */
  tagGone: boolean
}

/**
 * Remove the tag a released run added from the entries that still carry it,
 * except where a live run has billed the entry again under the same tag.
 * Failures are recorded against the entries, never thrown, and a retry takes
 * only those left. Holds the `invoice` lease, and throws when an invoice is
 * being created or tagged.
 */
export async function untagReleasedRun(runId: string): Promise<UntagResult> {
  const leased = await withInvoiceLease(() => untagReleasedRunLocked(runId))
  if (!leased) throw new Error("Another invoice is being created or tagged.")
  return leased.value
}

/** `untagReleasedRun` for a caller that already holds the `invoice` lease. */
export async function untagReleasedRunLocked(
  runId: string
): Promise<UntagResult> {
  const [run] = await db
    .select({
      id: invoiceRun.id,
      status: invoiceRun.status,
      tagName: invoiceRun.tagName,
      tagId: invoiceRun.tagId,
      projectId: invoiceRun.projectId,
      number: invoiceRun.xeroInvoiceNumber,
      windowFrom: invoiceRun.windowFrom,
      windowTo: invoiceRun.windowTo,
      template: project.invoiceTagTemplate,
    })
    .from(invoiceRun)
    .innerJoin(project, eq(project.id, invoiceRun.projectId))
    .where(eq(invoiceRun.id, runId))
  if (!run) throw new Error(`No invoice run ${runId}`)
  if (run.status !== "released")
    throw new Error(`Run ${runId} is ${run.status}: it is not released`)

  const rows = await db
    .select({ id: invoiceRunReleasedEntry.timeEntryId })
    .from(invoiceRunReleasedEntry)
    .where(
      and(
        eq(invoiceRunReleasedEntry.runId, runId),
        eq(invoiceRunReleasedEntry.untag, true)
      )
    )
  const pending = rows.map((r) => r.id)
  const { outcomes, gone } = pending.length
    ? await untagOutcomes(run, pending)
    : { outcomes: [], gone: false }
  const where = (ids: string[]) =>
    and(
      eq(invoiceRunReleasedEntry.runId, runId),
      inArray(invoiceRunReleasedEntry.timeEntryId, ids)
    )
  const ok = outcomes.filter((o) => !o.error).map((o) => o.timeEntryId)
  if (ok.length)
    await db
      .update(invoiceRunReleasedEntry)
      .set({ untag: false, untagError: gone ? TAG_GONE : null })
      .where(where(ok))
  for (const o of outcomes.filter((o) => o.error))
    await db
      .update(invoiceRunReleasedEntry)
      .set({ untagError: o.error })
      .where(where([o.timeEntryId]))
  return {
    removed: ok.length,
    failed: outcomes.length - ok.length,
    tagGone: gone,
  }
}
