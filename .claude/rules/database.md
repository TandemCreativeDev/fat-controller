---
paths:
  - "src/db/**"
  - "drizzle/**"
  - "drizzle.config.ts"
  - "scripts/seed.ts"
---

# Database rules

These are non-negotiable for new tables and columns. A schema PR that breaks one is rejected.

## Normalisation

- **3NF.** Every non-key column depends on the key, the whole key and nothing but the key.
- **Don't store anything derivable.** Compute it in `src/lib/*.ts` (or a view). Totals, counts, running balances and statuses that follow from other rows are not columns.
- **Atomic cells only.** No `jsonb`, `json`, array, or delimited or encoded text columns. Composite data becomes child rows keyed by `(parent_id, position)`.
- **Controlled redundancy** is allowed only when the database keeps it consistent (a composite FK to the source of truth, plus a trigger if the app would otherwise supply the value). App code never writes or syncs a redundant value.

## Relationships

- **No polymorphic relationships.** Every FK targets exactly one table. Never add `(target_type, target_id)` columns.
- Every FK states its `ON DELETE` behaviour on purpose.

## Enums, lookups and checks

- Use a `pgEnum` for a fixed option set that carries only a name.
- Use a **lookup table** only when options carry extra attributes or must be extensible without a migration. Don't add one without a stated reason.
- Use a `CHECK` only where an enum is impossible: numeric domains, ordering of two columns, or "column A is set when status is B".

## Drizzle and migrations

- Schema lives in `src/db/schema/*.ts`; change it, then `pnpm db:generate --name <what>`. Never edit a migration that has reached `main`.
- On an unmerged branch, change the schema and regenerate the PR's own migration instead of stacking a fix-up migration. Hand-written additions (such as a grant) go back in after regenerating.
- Migrations run on every production build against the live database while the old deploy still serves: add → backfill → remove in a later push. No renames or drops in one step.
- Drizzle is 1.0 rc: `drizzle({ client })` takes no `schema`; use `drizzle-orm/zod` for generated Zod schemas. Check `node_modules/drizzle-orm` types before using an API from memory.
- Money: `numeric(14,2)`, GBP. Raw Xero tables keep `raw jsonb` beside typed columns.
- A new table is decided in `src/lib/mcp/access.ts`, explained in `src/lib/mcp/glossary.ts`, and its `fc_analyst` grant is appended to the migration.
- Seed is idempotent (upsert / on conflict do nothing) and must never overwrite user-edited rows or passwords.

## Tests

Every constraint, trigger and composite FK gets a Vitest integration test against Docker Postgres. It proves that valid data passes and that the misuse it guards against fails.

## Existing exceptions

These predate the rules. Don't refactor them here, and don't copy them.

- `raw jsonb` on the raw Xero and Solidtime tables.
- `settings.value`.
- The date arrays on `project` (`extra_invoice_dates`, `skipped_invoice_dates`).
- The text keys of `invoice_expectation`, `running_cost_one_off` and `running_cost_fixed`.

### Deliberate exceptions on new tables

Each was decided on purpose, with its reason. Add a new one here, with its reason, only when the rule cannot hold.

- `invoice_run_entry.time_entry_id` has no foreign key to `solidtime_time_entry`, on purpose: the Solidtime sync deletes entries Solidtime no longer returns, and the ledger must outlive them.
- `invoice_run_deferred_entry.time_entry_id` has no foreign key to `solidtime_time_entry`, on purpose: an entry deleted in Solidtime leaves its deferral behind and is simply never billed.
- `invoice_run_released_entry.time_entry_id` has no foreign key to `solidtime_time_entry`, on purpose: the release record must outlive an entry deleted in Solidtime, which is then simply never billed again.
- `invoice_run_deferred_entry.user_id` has no foreign key to `solidtime_member`, and it and `started_at` copy the entry's own columns, on purpose: they are a snapshot of the running timer when the run was made, so the run still says whose time it left out and since when, whatever the Solidtime sync later does to its caches.
- `project.xero_item_code` has no foreign key to `xero_item.code`, on purpose: the Xero sync replaces the whole items cache on every run, and a code can move between items or vanish until Xero has it again.
- `invoice_run.xero_invoice_id` has no foreign key to `xero_invoice.invoice_id`, on purpose: the run records the invoice as soon as the `POST /Invoices` returns, and the invoice cache only catches up at the next sync.
- `reconcile_decision.xero_invoice_id` is a foreign key into a cache (`xero_invoice.invoice_id`, `ON DELETE CASCADE`), on purpose: the sync only upserts invoices, so the cascade fires only when an invoice is gone for good, and a decision about it has nothing left to answer for.
- `invoice_run.status` is a column although statuses usually follow from other rows: it is a workflow state, written by the create and tag steps as they finish, not derived from other rows. When a run fails, the step sets `failed` and writes the reason to `error`.
