# fat-controller database

Related: [`.claude/rules/database.md`](../.claude/rules/database.md) for the rules every schema change follows, and `src/db/schema/*.ts` for the column-level source of truth. This document explains the intent behind the structure.

## 1. Overview

One Postgres database: Docker Postgres 17 locally, Neon in production, both reached through Drizzle and `pg`. Migrations live in `drizzle/` and run on every production build. Which tables the MCP analyst may read is decided in `src/lib/mcp/access.ts`. A new table gets its `SELECT` grant to the `fc_analyst` role in the migration that creates it; older tables are granted through `scripts/analyst-role.sql`.

The schema falls into these areas, one file each under `src/db/schema`:

| File                                                  | Holds                                                                                                                                  |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `app.ts`                                              | `settings`: app-wide key/value settings.                                                                                               |
| `auth.ts`                                             | Better Auth's `user`, `session`, `account`, `verification` and `rate_limit`.                                                           |
| `oauth.ts`                                            | The MCP analyst's OAuth server (clients, tokens, consents) and `mcp_call`, its call log.                                               |
| `xero.ts`                                             | The Xero connection, the sync's run, lock and cursors, and the raw Xero caches (`xero_*`).                                             |
| `pnl.ts`                                              | `account_group` (how each Xero account is grouped), `xero_pnl_line` and the monthly P&L view.                                          |
| `ledger.ts`, `clients.ts`, `reporting.ts`, `staff.ts` | SQL views over the Xero caches that the dashboards read.                                                                               |
| `forecast.ts`                                         | The Solidtime caches (`solidtime_*`, `solidtime_tag` among them), projects, people, pay rates and the forecast's inputs and snapshots. |
| `invoicing.ts`                                        | The invoice ledger: which time each invoice run billed (section 3a).                                                                   |

---

## 2. Design principles

- **3NF by default.** Nothing derivable is stored; totals and statuses that follow from other rows are computed in `src/lib/*.ts` or a view.
- **Every foreign key states its `ON DELETE`.** A link with no foreign key is a listed exception with its reason.
- **Enums for fixed option sets, checks only where an enum cannot express the rule.**
- **Caches of outside systems are replaceable.** The Xero and Solidtime tables hold what the last sync returned, plus `raw jsonb`. Nothing the app owns depends on a cached row surviving the next sync.
- **Money is `numeric(14,2)` GBP.**
- **Every constraint has an integration test** against Docker Postgres (`tests/*.test.ts`).

---

## 3. Schema domains

### 3a. Invoicing

The app bills a project's tracked Solidtime time as a draft Xero invoice. Each attempt is an `invoice_run`; each time entry it billed is an `invoice_run_entry`. The ledger is what stops the same time being billed twice. Time logged late, finished and unbilled but started before the last run's `cutoff_at`, goes on the next invoice, back to the forecast start but never at or before an invoice outside the ledger (see 4d).

**`invoice_run`**: one attempt to bill a project's time over a window. Its `id` is sent to Xero as the `Idempotency-Key` of the invoice create, never on the invoice itself.

| Column                     | Type                                             | Notes                                                                                                                                                                                                                                             |
| -------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                       | `uuid` PK                                        | Random. Also the create's Xero `Idempotency-Key`.                                                                                                                                                                                                 |
| `project_id`               | `uuid` not null                                  | FK `project.id`, `ON DELETE RESTRICT`: a project that has billed cannot be deleted.                                                                                                                                                               |
| `window_from`, `window_to` | `timestamptz` not null                           | The billed window. Check `invoice_run_window_order`: `window_from < window_to`.                                                                                                                                                                   |
| `cutoff_at`                | `timestamptz` not null                           | Where the project's next billing window starts, once this run is `created` or `tagged`.                                                                                                                                                           |
| `status`                   | `invoice_run_status` not null, default `pending` | `pending`, `created`, `failed`, `tagged`, `released` (Xero deleted or voided the run's invoice; see 4b and 4e).                                                                                                                                   |
| `source`                   | `invoice_run_source` not null                    | `scheduled`, `manual`, or `reconciled` (a past Xero invoice the reconcile matched to the time it billed; see 4d).                                                                                                                                 |
| `xero_invoice_id`          | `uuid`                                           | The draft Xero created. No FK (see 4a). Unique (`invoice_run_xero_invoice_id_key`), several nulls allowed. Check `invoice_run_created_has_invoice`: set when `status` is `created` or `tagged`.                                                   |
| `xero_invoice_number`      | `text`                                           | Unique ignoring case (index `invoice_run_xero_invoice_number_upper_key` on `upper(xero_invoice_number)`, as the app compares numbers); several nulls allowed. Check `invoice_run_created_has_number`: set when `status` is `created` or `tagged`. |
| `total_gbp`                | `numeric(14,2)` not null                         | What the run billed.                                                                                                                                                                                                                              |
| `solidtime_total_gbp`      | `numeric(14,2)`                                  | Solidtime's billable total for the same time, when known, for comparison.                                                                                                                                                                         |
| `due_date`                 | `date`                                           | The invoice's due date.                                                                                                                                                                                                                           |
| `error`                    | `text`                                           | Why the run failed.                                                                                                                                                                                                                               |
| `tag_name`, `tag_id`       | `text`                                           | The Solidtime tag the run put on its entries, stored when it first tagged, so a later template change never loses it; untagging a released run removes this tag. Null until then. Check `invoice_run_tag_pair`: both set or both null.            |
| `created_by`               | `text`                                           | FK `user.id`, `ON DELETE SET NULL`: the run outlives the director who started it. Null for a scheduled run.                                                                                                                                       |
| `created_at`               | `timestamptz` not null, default now              |                                                                                                                                                                                                                                                   |

Indexes on the ledger's lookups: `invoice_run_project_cutoff_at_idx` on `invoice_run (project_id, cutoff_at)` (the since-last-invoice lookup), and `invoice_run_deferred_entry_time_entry_id_idx` and `invoice_run_released_entry_time_entry_id_idx` on `time_entry_id` (the preview's `exists()` checks; the primary keys lead with `run_id`).

**`invoice_run_entry`**: a time entry a run billed. A failed run keeps no entries, so its time can be billed again.

| Column             | Type                                                    | Notes                                                                                                              |
| ------------------ | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `run_id`           | `uuid` not null                                         | FK `invoice_run.id`, `ON DELETE CASCADE`. PK with `time_entry_id`.                                                 |
| `time_entry_id`    | `uuid` not null                                         | The Solidtime time entry. Unique (`invoice_run_entry_time_entry_id_key`): an entry is billed once. No FK (see 4a). |
| `duration_seconds` | `integer` not null                                      | The duration billed. Check `invoice_run_entry_duration_positive`: greater than 0.                                  |
| `tag_status`       | `invoice_entry_tag_status` not null, default `untagged` | `untagged`, `tagged`, `failed`: whether the invoice tag reached Solidtime.                                         |
| `tag_error`        | `text`                                                  | Why tagging failed.                                                                                                |

**`invoice_run_deferred_entry`**: a time entry whose timer was still running when a created run was made, so the run left it out. It started before the run's cutoff, so the next invoice of the project bills it once it is stopped. An entry deleted in Solidtime is never billed.

| Column          | Type                   | Notes                                                                                                                                                                                                                                     |
| --------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run_id`        | `uuid` not null        | FK `invoice_run.id`, `ON DELETE CASCADE`. PK with `time_entry_id`.                                                                                                                                                                        |
| `time_entry_id` | `uuid` not null        | The running Solidtime time entry. No FK (see 4a).                                                                                                                                                                                         |
| `user_id`       | `uuid` not null        | Who ran the timer, copied from the entry when the run was made. No FK: `solidtime_member` is a cache the sync replaces.                                                                                                                   |
| `started_at`    | `timestamptz` not null | When the timer started, copied from the entry. A snapshot, with `user_id`, so the run still says whose time it left out and since when, and tagging can list the entry from that start, whatever the sync later does to the cached entry. |

**`invoice_cron_miss`**: why the daily cron did not create a project's invoice on one of its invoice dates, so the Invoices page can say so. A later attempt that day replaces it, and one that creates the invoice removes it. The page stops showing it once any run that is not reconciled is made on or after that date.

| Column         | Type                                 | Notes                                                                                                                        |
| -------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `project_id`   | `uuid` not null                      | FK `project.id`, `ON DELETE CASCADE`. PK with `invoice_date`.                                                                |
| `invoice_date` | `date` not null                      | The London invoice date the cron ran for.                                                                                    |
| `outcome`      | `invoice_cron_miss_outcome` not null | `skipped` (the preview was blocked, or another create held the lease) or `failed` (Xero or the create refused, or an error). |
| `reason`       | `text` not null                      | The cron's reason, as shown on the page.                                                                                     |
| `attempted_at` | `timestamptz` not null, default now  | The latest attempt that day.                                                                                                 |

**`invoice_run_released_entry`**: a time entry a released run had billed. The release moves the run's `invoice_run_entry` rows here, so the time can be billed again, and keeps them to take the run's Solidtime tag off.

| Column          | Type                                | Notes                                                                                                                                                                                                                |
| --------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run_id`        | `uuid` not null                     | FK `invoice_run.id`, `ON DELETE CASCADE`. PK with `time_entry_id`.                                                                                                                                                   |
| `time_entry_id` | `uuid` not null                     | The Solidtime time entry. No FK (see 4a).                                                                                                                                                                            |
| `untag`         | `boolean` not null                  | The run's tag is still to come off the entry. Set when the entry was tagged; cleared once Solidtime confirms, once the tag is gone from Solidtime, or when a live run has billed the entry again under the same tag. |
| `untag_error`   | `text`                              | Why the last untag failed, or a note that the tag no longer exists in Solidtime.                                                                                                                                     |
| `released_at`   | `timestamptz` not null, default now | When the entry was released.                                                                                                                                                                                         |

**`reconcile_decision`**: a director's answer for a past Xero invoice the reconcile could not match. One per invoice.

| Column                     | Type                                | Notes                                                                                                                                                                                                                        |
| -------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `xero_invoice_id`          | `uuid` PK                           | FK `xero_invoice.invoice_id`, `ON DELETE CASCADE`: the decision goes with its invoice (an exception to 4a, see there).                                                                                                       |
| `kind`                     | `reconcile_decision_kind` not null  | `window` (claims the time entries starting within the dates), `lump_sum` (keeps the invoice's own window whatever its figures), `skip` (billed no tracked time).                                                             |
| `window_from`, `window_to` | `date`                              | London dates, both inclusive. Check `reconcile_decision_window_dates`: both set when `kind` is `window`, both null otherwise. Check `reconcile_decision_window_order`: `window_from <= window_to` (a single day is allowed). |
| `decided_by`               | `text`                              | FK `user.id`, `ON DELETE SET NULL`: the decision outlives the director who made it.                                                                                                                                          |
| `decided_at`               | `timestamptz` not null, default now | A `reconciled` run recorded before this time is rebuilt, with those of later invoices under the code.                                                                                                                        |

**Reconcile columns on the Xero invoice caches:**

| Column                        | Type          | Notes                                                                                                                                                   |
| ----------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `xero_invoice.sent_at`        | `timestamptz` | When Xero last recorded the invoice as sent, read from its history; null until then. The sync never overwrites it. Closes the invoice's billing window. |
| `xero_invoice_line.item_code` | `text`        | The Xero item the line bills; null for a free-text line. Tells a day-rate line from any other.                                                          |

**`xero_item`**: Xero's inventory items, cached by the sync so an invoice line can name an item and its price.

| Column             | Type                              | Notes                          |
| ------------------ | --------------------------------- | ------------------------------ |
| `item_id`          | `uuid` PK                         | Xero's `ItemID`.               |
| `code`             | `text` not null                   | Unique (`xero_item_code_key`). |
| `name`             | `text`                            |                                |
| `is_sold`          | `boolean` not null, default false |                                |
| `sales_unit_price` | `numeric(18,4)`                   | Xero's sales unit price.       |
| `sales_tax_type`   | `text`                            |                                |
| `updated_at`       | `timestamptz`                     | Xero's `UpdatedDateUTC`.       |
| `raw`              | `jsonb` not null                  | The item as Xero returned it.  |

**Invoice settings on `project`:**

| Column                 | Type                                            | Notes                                                                                                                                                                                                               |
| ---------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `xero_item_code`       | `text`                                          | The Xero item the invoice lines bill against; it wins when set. Null: each preview uses the item on the code's latest invoice if still sold at the charge rate, else the one sold item at the rate. No FK (see 4a). |
| `invoice_line_split`   | `invoice_line_split` not null, default `single` | `single` (one line) or `member` (one line per team member).                                                                                                                                                         |
| `invoice_tag_template` | `text` not null, default `{number}`             | The tag written to each billed time entry; `{number}` becomes the invoice number.                                                                                                                                   |

---

## 4. Key design decisions

### 4a. No foreign keys into the caches

The ledger links to things the app does not own, and none of those links is a foreign key:

- `invoice_run_entry.time_entry_id` to `solidtime_time_entry`: the Solidtime sync deletes entries Solidtime no longer returns, and the ledger must outlive them, or deleted time could be billed again.
- `invoice_run_deferred_entry.time_entry_id` to `solidtime_time_entry`, for the same reason: an entry deleted in Solidtime leaves its deferral behind, and is simply never billed.
- `invoice_run_released_entry.time_entry_id` to `solidtime_time_entry`, for the same reason: the release record must outlive an entry deleted in Solidtime, which is then simply never billed again.
- `invoice_run.xero_invoice_id` to `xero_invoice.invoice_id`: the run records the invoice when `POST /Invoices` returns, and the invoice cache only has it after the next sync.
- `project.xero_item_code` to `xero_item.code`: the sync replaces the whole items cache on every run, and a code can move between items or vanish from Xero.
- `solidtime_time_entry.raw->'tags'` to `solidtime_tag.id`: the entry's tags are a jsonb array of Solidtime tag ids, resolved to names through `solidtime_tag`, a replaceable cache the Solidtime sync refills and prunes. A tag id with no cached name is simply not read as an invoice number.

One link into a cache is a foreign key, on purpose: `reconcile_decision.xero_invoice_id` to `xero_invoice.invoice_id`, `ON DELETE CASCADE`. A decision only means something for an invoice the app has synced, and the sync only upserts `xero_invoice` rows (it replaces an invoice's lines, never the invoice), so the cascade fires only when an invoice is deleted outright, and then its decision has nothing left to answer for. The app also deletes decisions itself: undoing a decision deletes that invoice's row, and "Rebuild past invoices" in Settings deletes every row before it rebuilds the `reconciled` runs.

### 4b. Run status is a workflow state

`invoice_run.status` is a column, although statuses that follow from other rows are not. It records how far a run got: the create step sets `created` once Xero returns the draft, and the tag step sets `tagged` once the time entries carry the invoice tag. A run that fails is set to `failed` with the reason in `error`, and its entries are removed so the time can be billed again. A `created` or `tagged` run that is not `reconciled` is set to `released` by the sync once Xero shows its invoice `DELETED` or `VOIDED` (see 4e).

### 4c. The items cache is replaced, not merged

Xero returns every item on each request, so the sync deletes all `xero_item` rows and inserts what Xero sent, in one transaction. Merging by `item_id` would break the unique `code` whenever two items swap codes or a new item takes the code of a renamed one.

### 4d. Past invoices enter the ledger as `reconciled` runs

Invoices raised in Xero before the app, or outside it, are matched to the time entries they billed and recorded once as `invoice_run` rows with `source` `reconciled`, so the ledger stops that time being billed again. A director's `reconcile_decision` settles an invoice the matching could not. Because `xero_invoice_number` is unique, and the reconcile compares numbers case-insensitively, an invoice is never recorded when the ledger holds its number for another invoice, or when another invoice in Xero under the code has the same number. It stays flagged, and the preview starts after it.

Time logged late is never billed from past invoices' time: not at or before the latest `cutoff_at` of a `reconciled` run that ends by the `window_from` of the app's first run, nor inside the window (`window_from`, `cutoff_at`] of a `reconciled` run that ends after it. Unbilled time there is time no past invoice matched: it may have been written off, billed as a lump sum or settled by a decision, so the app never bills it on its own. Late time in the app's own windows is still billed, even when a later past invoice was reconciled after them. Late time tagged for an invoice number under the code (by the rule below) stays with that invoice, and prepaid time stays out.

A time entry tagged with an invoice number goes on that invoice whenever it was logged; the tag names come from `solidtime_tag`, compared case-insensitively. An invoice with tagged entries takes only those, and an invoice without them takes the untagged entries in its window, never an entry tagged for another number. Any tag of the project's number prefix (`<code>-I`, any case) followed by digits only counts as an invoice number, even one Xero has not raised yet (a tag such as `<code>-Internal` stays an ordinary tag), so time tagged for the next invoice stays out of a past invoice's window and the app's next draft bills it. A director's decision keeps to the same rule: a window decision also takes the entries tagged with its invoice's number, and a skip leaves them on no invoice. A run whose entries no longer agree with their tags is rebuilt.

Time on a Solidtime project marked `project_solidtime.prepaid` is already paid for: an invoice that bills by the day leaves it out of its window unless the entry is tagged with the invoice's number, and the preview bills it only when tagged with the number the draft will take. A lump-sum invoice still takes it.

### 4e. A deleted or voided invoice releases its run

When Xero shows an app-created run's invoice `DELETED` or `VOIDED`, the sync releases the run under the `invoice` lease: its `invoice_run_entry` rows move to `invoice_run_released_entry`, its `status` becomes `released`, and its Solidtime tag is taken off the entries. The freed entries, and any its timer deferrals held, are billed by the next invoice of whichever project the entry sits in, whatever their start.

A released run keeps its `xero_invoice_number`, so the number is never reused: the next invoice takes a new one, and an invoice raised by hand in Xero under the released number stays flagged ("number already in the ledger for another invoice", see 4d).

A director may delete the app's draft and re-raise the time by hand. That invoice is flagged, so it never enters the ledger, and the freed entries would otherwise be offered again and billed twice. So a freed entry that started at or before the latest sent time of the project's flagged invoices is left out of the preview and the forecast, as that invoice may have billed it; freed entries that started after it are still billed. Time logged late is held the same way. Settling the flagged invoice (4d) clears the hold. Entries a live run deferred for a running timer are not affected.
