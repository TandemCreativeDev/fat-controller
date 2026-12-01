import type { ForecastWarning } from "@/lib/forecast"

/** Warnings from the setup rather than the figures (see setupWarnings). */
type SetupWarningKind = "token_expiry" | "unmapped_project" | "unmapped_member"

export type WarningLink = { href: string; label: string }

/**
 * Where each warning is put right. Typed against every kind, so a new warning
 * fails the typecheck until it says where to fix it.
 */
export const WARNING_LINKS: Record<
  ForecastWarning["kind"] | SetupWarningKind,
  WarningLink
> = {
  no_balance: { href: "/settings", label: "Sync now" },
  reconciliation: {
    href: "/forecast?tab=timeline",
    label: "Check the Timeline",
  },
  breakdown: { href: "/forecast?tab=timeline", label: "Check the Timeline" },
  invoice_not_linked: {
    href: "/settings/projects",
    label: "Link it to a project",
  },
  contractor_paid_no_bill: {
    href: "/forecast?tab=bills",
    label: "Enter the bill",
  },
  bill_unmatched: { href: "/forecast?tab=bills", label: "Check the bill" },
  invoice_missed: {
    href: "/forecast?tab=money-in",
    label: "Check Money in",
  },
  check_coding: {
    href: "/forecast?tab=running-costs",
    label: "Check Running costs",
  },
  token_expiry: { href: "/settings", label: "Replace the token" },
  unmapped_project: { href: "/settings/projects", label: "Map it" },
  unmapped_member: { href: "/settings/people", label: "Map them" },
}

export function warningLink(kind: string): WarningLink | null {
  return Object.hasOwn(WARNING_LINKS, kind)
    ? WARNING_LINKS[kind as keyof typeof WARNING_LINKS]
    : null
}
