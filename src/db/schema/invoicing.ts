import { sql } from "drizzle-orm"
import {
  boolean,
  check,
  date,
  index,
  integer,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core"

import { user } from "./auth"
import { project } from "./forecast"
import { xeroInvoice } from "./xero"

const money = (name: string) => numeric(name, { precision: 14, scale: 2 })
const tstz = (name: string) => timestamp(name, { withTimezone: true })

export const invoiceRunStatus = pgEnum("invoice_run_status", [
  "pending",
  "created",
  "failed",
  "tagged",
  "released",
])
export const invoiceRunSource = pgEnum("invoice_run_source", [
  "scheduled",
  "manual",
  "reconciled",
])
export const invoiceEntryTagStatus = pgEnum("invoice_entry_tag_status", [
  "untagged",
  "tagged",
  "failed",
])

/**
 * One attempt to bill a project's time. `id` is also sent to Xero as the
 * `Idempotency-Key` of the invoice create.
 */
export const invoiceRun = pgTable(
  "invoice_run",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    windowFrom: tstz("window_from").notNull(),
    windowTo: tstz("window_to").notNull(),
    cutoffAt: tstz("cutoff_at").notNull(),
    status: invoiceRunStatus("status").notNull().default("pending"),
    source: invoiceRunSource("source").notNull(),
    xeroInvoiceId: uuid("xero_invoice_id"),
    xeroInvoiceNumber: text("xero_invoice_number"),
    totalGbp: money("total_gbp").notNull(),
    solidtimeTotalGbp: money("solidtime_total_gbp"),
    dueDate: date("due_date"),
    error: text("error"),
    /**
     * The Solidtime tag the run puts on its entries, named as it was when the
     * run first tagged, so a later template change never loses it. Null until
     * then.
     */
    tagName: text("tag_name"),
    tagId: text("tag_id"),
    /** Null for a scheduled run. */
    createdBy: text("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: tstz("created_at").notNull().defaultNow(),
  },
  (t) => [
    unique("invoice_run_xero_invoice_id_key").on(t.xeroInvoiceId),
    uniqueIndex("invoice_run_xero_invoice_number_upper_key").on(
      sql`upper(${t.xeroInvoiceNumber})`
    ),
    index("invoice_run_project_cutoff_at_idx").on(t.projectId, t.cutoffAt),
    check("invoice_run_window_order", sql`${t.windowFrom} < ${t.windowTo}`),
    check(
      "invoice_run_created_has_invoice",
      sql`${t.status} not in ('created', 'tagged') or ${t.xeroInvoiceId} is not null`
    ),
    check(
      "invoice_run_created_has_number",
      sql`${t.status} not in ('created', 'tagged') or ${t.xeroInvoiceNumber} is not null`
    ),
    check(
      "invoice_run_tag_pair",
      sql`(${t.tagName} is null) = (${t.tagId} is null)`
    ),
  ]
)

/**
 * A time entry a run billed. A failed run keeps no entries, so its time can be
 * billed again.
 */
export const invoiceRunEntry = pgTable(
  "invoice_run_entry",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => invoiceRun.id, { onDelete: "cascade" }),
    /**
     * No foreign key to `solidtime_time_entry` on purpose: the Solidtime sync
     * deletes entries Solidtime no longer returns, and the ledger must outlive them.
     */
    timeEntryId: uuid("time_entry_id").notNull(),
    durationSeconds: integer("duration_seconds").notNull(),
    tagStatus: invoiceEntryTagStatus("tag_status")
      .notNull()
      .default("untagged"),
    tagError: text("tag_error"),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.timeEntryId] }),
    unique("invoice_run_entry_time_entry_id_key").on(t.timeEntryId),
    check("invoice_run_entry_duration_positive", sql`${t.durationSeconds} > 0`),
  ]
)

/**
 * A time entry whose timer was still running when a run was created, so the
 * run left it out. It started before the run's cutoff, so the next invoice
 * bills it by this record once it is stopped.
 */
export const invoiceRunDeferredEntry = pgTable(
  "invoice_run_deferred_entry",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => invoiceRun.id, { onDelete: "cascade" }),
    /** No foreign key, as in `invoice_run_entry`: an entry deleted in Solidtime is simply never billed. */
    timeEntryId: uuid("time_entry_id").notNull(),
    userId: uuid("user_id").notNull(),
    startedAt: tstz("started_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.timeEntryId] }),
    index("invoice_run_deferred_entry_time_entry_id_idx").on(t.timeEntryId),
  ]
)

export const invoiceCronMissOutcome = pgEnum("invoice_cron_miss_outcome", [
  "skipped",
  "failed",
])

/**
 * Why the cron did not create a project's invoice on one of its invoice dates.
 * A later attempt that day replaces it, and one that creates the invoice
 * removes it.
 */
export const invoiceCronMiss = pgTable(
  "invoice_cron_miss",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    invoiceDate: date("invoice_date").notNull(),
    outcome: invoiceCronMissOutcome("outcome").notNull(),
    reason: text("reason").notNull(),
    attemptedAt: tstz("attempted_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.invoiceDate] })]
)

/**
 * A time entry a run billed before Xero deleted or voided its invoice. The
 * entry is free to be billed again, so the next invoice for the project takes
 * it whatever its start. `untag` says the run's Solidtime tag is still on it.
 */
export const invoiceRunReleasedEntry = pgTable(
  "invoice_run_released_entry",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => invoiceRun.id, { onDelete: "cascade" }),
    /** No foreign key, as in `invoice_run_entry`. */
    timeEntryId: uuid("time_entry_id").notNull(),
    untag: boolean("untag").notNull(),
    untagError: text("untag_error"),
    releasedAt: tstz("released_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.timeEntryId] }),
    index("invoice_run_released_entry_time_entry_id_idx").on(t.timeEntryId),
  ]
)

export const reconcileDecisionKind = pgEnum("reconcile_decision_kind", [
  "window",
  "lump_sum",
  "skip",
])

/**
 * A director's answer for a past Xero invoice the reconcile could not match:
 * `window` claims the time entries starting within the dates, `lump_sum` keeps
 * the invoice's own window whatever its figures, `skip` says it billed no
 * tracked time.
 */
export const reconcileDecision = pgTable(
  "reconcile_decision",
  {
    xeroInvoiceId: uuid("xero_invoice_id")
      .primaryKey()
      .references(() => xeroInvoice.invoiceId, { onDelete: "cascade" }),
    kind: reconcileDecisionKind("kind").notNull(),
    windowFrom: date("window_from"),
    windowTo: date("window_to"),
    decidedBy: text("decided_by").references(() => user.id, {
      onDelete: "set null",
    }),
    decidedAt: tstz("decided_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "reconcile_decision_window_dates",
      sql`(${t.kind} = 'window' and ${t.windowFrom} is not null and ${t.windowTo} is not null) or (${t.kind} <> 'window' and ${t.windowFrom} is null and ${t.windowTo} is null)`
    ),
    check(
      "reconcile_decision_window_order",
      sql`${t.windowFrom} <= ${t.windowTo}`
    ),
  ]
)
