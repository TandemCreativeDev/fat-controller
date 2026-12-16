import type { ForecastWarning } from "@/lib/forecast"

/** Warnings from the setup rather than the figures (see setupWarnings). */
type SetupWarningKind = "token_expiry" | "unmapped_project" | "unmapped_member"

export type WarningLink = { href: string; label: string }

/**
 * Where in the app each warning is put right, or null when it can't be fixed
 * here. Typed against every kind, so a new warning fails the typecheck until
 * it's decided.
 */
export const WARNING_LINKS: Record<
  ForecastWarning["kind"] | SetupWarningKind,
  WarningLink | null
> = {
  // The Xero card on Settings has the Sync button.
  no_balance: { href: "/settings", label: "Sync now" },
  // The bank lines behind the difference are on the Timeline.
  reconciliation: {
    href: "/forecast?tab=timeline",
    label: "Check the Timeline",
  },
  // A fault in the forecast itself, not something to set.
  breakdown: null,
  // Invoices belong to the project whose code starts their number.
  invoice_not_linked: {
    href: "/settings/projects",
    label: "Check project codes",
  },
  // Each bill's Mark paid picks the payment; Add another bill is beside them.
  contractor_paid_no_bill: {
    href: "/forecast?tab=bills",
    label: "Match it to a bill",
  },
  // Paid bills, with Unmatch, are at the foot of the Bills tab.
  bill_unmatched: {
    href: "/forecast?tab=bills",
    label: "Check it under Paid bills",
  },
  // Create it on the Invoices page, which says why the cron did not.
  invoice_missed: { href: "/invoices", label: "Create it on Invoices" },
  // Past invoices on the Invoices page match it to the time it billed.
  invoice_no_ledger: {
    href: "/invoices?tab=past",
    label: "See why in Past invoices",
  },
  // The time was deleted in Solidtime, so there's nothing to set here.
  ledger_entry_missing: null,
  // Billed time is put back in Solidtime, by whoever edited it.
  ledger_entry_edited: null,
  // The account's group is set in Settings → Accounts.
  check_coding: { href: "/settings/accounts", label: "Group the account" },
  // The token lives in the server's environment, not in the app.
  token_expiry: null,
  unmapped_project: { href: "/settings/projects", label: "Map it" },
  unmapped_member: { href: "/settings/people", label: "Map them" },
}

export function warningLink(kind: string): WarningLink | null {
  return Object.hasOwn(WARNING_LINKS, kind)
    ? WARNING_LINKS[kind as keyof typeof WARNING_LINKS]
    : null
}
