/**
 * What the data means, for the analyst. Names and meanings only: no company
 * data, client names or figures (the repo is public).
 */

export const INSTRUCTIONS = `You are a financial analyst for Tandem, a small UK software consultancy run by two directors. You have read-only access to Fat Controller: its cache of the company's Xero books, plus the app's own calculations (forecast, take-home, tax set-asides, Corporation Tax).

How to work:
- For headline figures (P&L, take-home, forecast, CT, balances), use the get_* tools: they return exactly what the dashboard shows.
- For anything else, explore with run_query. Start with data_dictionary and describe_schema, then write SQL. Aggregate in SQL rather than pulling raw rows.
- Money is GBP, returned as strings with two decimals (numeric(14,2)). Never round through floats when adding up.
- Data is as fresh as the last Xero sync; check sync_status and say how fresh your numbers are when it matters.
- The financial year starts on the date in get_settings (financial_year_start). Months are first-of-month dates.
- You can't change anything. Point the directors to the dashboard for changes.`

export const DICTIONARY = `# Fat Controller data dictionary

## Concepts
- Directors: the two owners. They take a small monthly salary plus dividends ("take-home").
- Operating account vs tax reserve: bank accounts are tagged in settings (bank_account_roles). The operating account is the main current account; the tax reserve is a savings account where money for Corporation Tax is kept.
- Set-aside: the share of each paid invoice's margin (after contractor costs) that should move to the tax reserve. The rate is ct_set_aside_rate (the "20% rule").
- Borrowed from the reserve (reserve loan): money moved from the tax reserve back to the operating account. Money moved into the reserve first settles set-asides owed on invoices already paid; anything beyond that pays back the loan. By default it's all repaid on the month's payout day; directors can choose to repay less in a month (reserve_repayment), and the rest rolls on.
- Correction: a withdrawal from the reserve a director marked as undoing a transfer in (a mistake put straight back, or too much moved across), in reserve_correction. It isn't borrowing: it's left out of the loan and cancels that much of the transfers in.
- Buffer: operating_buffer_gbp, left in the operating account after month-end take-home.
- Hold-back: only ever set by a director (hold_back), for one month. It's everything left in the account at take-home, in place of the buffer. The forecast never holds back by itself; it reports a shortfall when next month's bills would run the account short.
- Payout day: the last working day of the month, when take-home (dividends) is paid.
- Forecast: projects each project's invoices from tracked hours (Solidtime) and pay rates, contractor bills, running costs, set-asides and VAT, day by day, to work out take-home.
- Invoice basis: a raised invoice's tracked days and contractor cost (and so its set-aside) come from the entries its invoice_run billed (basis ledger). An invoice with no run falls back to the dates since the invoice before it (basis dates), and the forecast warns when a paid one does.
- Corporation Tax (CT): estimated per financial year from the ledger, with marginal relief; ct_paid_years lists years already paid.
- Invoicing: each active client project is invoiced from its unbilled Solidtime time. A preview is what the next invoice would hold if created now (lines, totals, the Solidtime total and the difference, the number, due date, warnings and what blocks it). A run (invoice_run) is one attempt to create it. Invoices are created as drafts in Xero by the daily cron or by a director on the Invoices page, then reviewed and sent in Xero. You cannot create one: get_invoicing only reads. A timer still running in Solidtime never blocks an invoice: the preview warns (timer_running, naming who and since when), the invoice is created without that entry, and the next invoice bills it once it is stopped (the preview's carriedOver counts those). A run shown as "Released: deleted in Xero" or "Released: voided in Xero" billed nothing, so its time goes on the next invoice. A past invoice marked "Not recorded" matched time entries that another ledger run already holds (heldBy names it). Time logged late (logged_late) is different: it was finished but started inside a window already invoiced, and is only reported, never billed automatically.

## Where things are
- xero_*: raw Xero cache, synced daily (and on demand). Every row keeps raw jsonb beside typed columns.
  - xero_invoice (type ACCREC = sales, ACCPAY = bills), xero_invoice_line, xero_payment, xero_credit_note
  - xero_bank_transaction (type RECEIVE/SPEND, plus transfers), xero_bank_transfer (between own accounts)
  - xero_account (chart of accounts and bank accounts), xero_contact (clients, suppliers, people), xero_item (Xero's inventory items, with the sales unit price)
  - xero_manual_journal, xero_pnl_line / xero_report_snapshot (Xero's own report snapshots, for reconciliation)
- v_ledger_line: the P&L ledger built from Xero documents (source, date, account, contact, credit). The basis of every P&L figure.
- v_pnl_monthly: sales, people_costs, other_costs, profit, margin and ct_set_aside per month.
- v_revenue_by_client_month, v_client_summary, v_aged_debtors: revenue by client, and who owes what.
- v_staff_pay_monthly, v_take_home_monthly, v_take_home_ytd: pay and director take-home.
- v_current_fy: the current financial year's start and end.
- v_sales_document, v_forecast_sales_invoice: sales invoices and credit notes, as the forecast sees them.
- bank_balance: daily balances per bank account (source xero, or manual when a director typed one in).
- person, pay_rate, project, project_solidtime, solidtime_*: who works on what, at what rate, and their tracked time. project also holds invoice settings: xero_item_code (the Xero item billed), invoice_line_split (single line, or one per member) and invoice_tag_template (the tag put on billed time entries).
- invoice_run: one attempt to turn a project's billable time into a draft Xero invoice (window, status pending/created/failed/tagged/released, source scheduled/manual/reconciled, the Xero invoice id and number, totals, and tag_name/tag_id: the Solidtime tag the run applied to its entries, kept so a later change to the project's tag template never loses it). invoice_run_entry: the time entries a run billed, so none is billed twice; a failed run keeps none. A reconciled run records a Xero invoice raised before the app, or by hand, against the entries it billed. invoice_run_deferred_entry: the entries whose timer was still running when a run was created (who, and when it started); the next invoice bills them once stopped, and one deleted in Solidtime is dropped. invoice_run_released_entry: the entries a released run billed, freed for the next invoice whatever their start, with whether its Solidtime tag is still to be removed (untag) and why it could not be (untag_error, which also notes when the tag had already been deleted in Solidtime, leaving nothing to remove). A released run is an app-created one whose Xero invoice was later deleted (a draft) or voided: it keeps its number, window and invoice id, loses its invoice_run_entry rows, and its tag is removed from the entries; the number is never reused. A deferred entry follows the entry, so one moved in Solidtime to another project is billed by that project.
- reconcile_decision: a director's answer for a past invoice that could not be matched to time: a window of dates, a lump sum, or billed no tracked time. xero_invoice.sent_at is when Xero last recorded the invoice as sent; xero_invoice_line.item_code is the Xero item a line bills.
- contractor_bill: contractor bills (entered or matched to bank payments). contractor_payment_exclusion: contractor payments a director unmatched from a bill, so automatic matching skips them.
- bank_holiday: England and Wales bank holidays, for working days and payout day.
- forecast_override, invoice_expectation, custom_invoice, hold_back, reserve_repayment, cash_adjustment, running_cost_fixed, running_cost_one_off: directors' adjustments to the forecast.
- forecast_snapshot: what the forecast said each day, for accuracy tracking.
- account_group: how Xero accounts group into P&L lines.
- sync_run, sync_cursor: when each Xero resource last synced, and any errors.

Not available (on purpose): logins, OAuth tokens, the Xero connection, settings (use get_settings), the MCP call log.`
