import type { getClientMonthGrid, getClientTable } from "@/lib/clients-store"
import type { CtPage, SetAsidesPage } from "@/lib/ct-store"
import type {
  AccuracyRow,
  BillPlan,
  BuiltInvoice,
  CashMonth,
  ExpectedMoney,
  ForecastResult,
  ForecastWarning,
  InvoicePayment,
  MonthBreakdown,
  ReserveWithdrawal,
  RunningCostTally,
  SetAsideProgress,
  TimelineEvent,
} from "@/lib/forecast"
import type { ForecastPageData } from "@/lib/forecast-store"
import type { PaidInvoice, PaidYear } from "@/lib/forecast-views"
import type { InvoicePreview, Warning } from "@/lib/invoice-store"
import type {
  InvoicingPage,
  InvoicingPastInvoices,
  InvoicingProject,
  InvoicingRun,
  PastInvoice,
} from "@/lib/invoicing-store"
import type { PnlMonth, getCostsByAccount } from "@/lib/pnl-store"
import type { SettingKey } from "@/lib/settings"
import type { StaffMember, getStaffPay } from "@/lib/staff-store"

/**
 * Parity between the app and the MCP analyst. Anything the app shows must be
 * reachable from an MCP tool, or be marked hidden here with a reason, so
 * nothing can be built in one without the other:
 *
 * - The Records below are typed against the app's own types, so adding a
 *   forecast field, a Forecast page field, a setting, or a field nested in
 *   what a tool returns (NESTED) fails the typecheck until it's mapped here.
 * - tests/mcp-parity.test.ts checks every app page is mapped to the tools that
 *   cover it, every tool named here exists, every readable table is in the
 *   MCP's data dictionary, and real tool output carries no nested field that
 *   NESTED doesn't list.
 */

/** Every MCP tool, in the order the server registers them. */
export const TOOLS = [
  "data_dictionary",
  "describe_schema",
  "run_query",
  "explain_query",
  "sample_table",
  "get_balances",
  "get_pnl",
  "get_clients",
  "get_aged_debtors",
  "get_staff_pay",
  "get_take_home",
  "get_forecast",
  "get_corporation_tax",
  "get_set_asides",
  "get_settings",
  "sync_status",
  "get_analysis_pack",
  "get_forecast_pack",
  "get_invoicing",
  "enter_bill",
  "add_bill",
] as const
export type ToolName = (typeof TOOLS)[number]

/**
 * The tools that change anything. Writes are kept to small, fiddly entries a
 * director would otherwise copy across by hand (such as a bill's exact total
 * from an email); everything else is changed on the dashboard.
 */
export const WRITE_TOOLS = [
  "enter_bill",
  "add_bill",
] as const satisfies readonly ToolName[]

/** Hidden from the MCP on purpose: the reason is required. */
type Hidden = { hidden: string }

/**
 * Each page under src/app/(app), by route, and the tools that give the
 * analyst what it shows. A new page fails the parity test until it's here.
 */
export const PAGES: Record<string, readonly ToolName[] | Hidden> = {
  "/": { hidden: "Redirects to /forecast." },
  "/forecast": [
    "get_forecast",
    "get_balances",
    "get_forecast_pack",
    "enter_bill",
    "add_bill",
  ],
  "/invoices": ["get_invoicing", "run_query"],
  "/pnl": ["get_pnl", "get_analysis_pack"],
  "/clients": ["get_clients", "get_aged_debtors"],
  "/staff": ["get_staff_pay", "get_take_home"],
  "/set-asides": ["get_set_asides"],
  "/corporation-tax": ["get_corporation_tax"],
  "/settings": ["sync_status"],
  "/settings/rules": ["get_settings"],
  "/settings/projects": ["run_query"],
  "/settings/people": ["run_query"],
  "/settings/accounts": ["get_settings", "run_query"],
  "/settings/password": { hidden: "A director's own password." },
  "/settings/claude": { hidden: "The MCP's own connections." },
}

/** Sections of get_forecast. "always" fields come back with every call. */
export const FORECAST_SECTIONS = [
  "months",
  "timeline",
  "invoices",
  "expected_money",
  "bills",
  "running_costs",
  "accuracy",
  "reserve_loan",
  "history",
  "warnings",
] as const
export type ForecastSection = (typeof FORECAST_SECTIONS)[number]

type ReadyForecast = Extract<ForecastResult, { blocked: false }>

/** Where every field of the forecast goes in get_forecast. */
export const FORECAST_FIELDS: Record<
  Exclude<keyof ReadyForecast, "blocked">,
  ForecastSection | "always"
> = {
  today: "always",
  buffer: "always",
  financialYearStart: "always",
  paymentsFrom: "always",
  trackingFrom: "always",
  directorCount: "always",
  salaryPerMonth: "always",
  taxReserveBalance: "always",
  reserveOwed: "always",
  contractors: "always",
  months: "months",
  timeline: "timeline",
  invoices: "invoices",
  expectedMoney: "expected_money",
  bills: "bills",
  runningCostAverage: "running_costs",
  runningCosts: "running_costs",
  reserveWithdrawals: "reserve_loan",
  setAsides: "reserve_loan",
  cashHistory: "history",
  invoicePayments: "history",
  warnings: "warnings",
}

/** Where every field the Forecast page loads goes in the MCP. */
export const FORECAST_PAGE_FIELDS: Record<
  keyof ForecastPageData,
  ToolName | ForecastSection | Hidden
> = {
  result: "get_forecast",
  warnings: "warnings",
  accuracy: "accuracy",
  unlinkedPayments: "bills",
  xeroClosing: "get_balances",
  taxReserveBalance: "get_balances",
  reserveOwed: "get_balances",
  manualBalance: "get_balances",
  lastXeroSync: "get_balances",
  settings: "get_settings",
  ctPaidYears: "get_settings",
  people: "run_query",
  adjustments: "run_query",
  setup: { hidden: "Setup checklist for the page itself." },
  operatingAccountId: { hidden: "An internal ID; roles are in get_settings." },
}

/** Every warning an invoice preview gives, and the tool that shows it. */
export const INVOICE_WARNINGS: Record<Warning["kind"], ToolName | Hidden> = {
  flagged_invoices: "get_invoicing",
  timer_running: "get_invoicing",
}

type ElementOf<T> = T extends readonly (infer E)[] ? E : T
type FieldsOf<T> = T extends unknown ? keyof T : never

/** One nested shape a tool returns: where it sits in the result, and every field it carries. */
export type NestedShape = {
  tool: ToolName
  /** Dot path from the result's root: "" is the root, arrays are walked through. */
  path: string
  /** Returned by the tool as it is, or hidden with a reason (and so never returned). */
  fields: Record<string, true | Hidden>
}

/** `T` is the shape or an array of it: the fields are typed against one element. */
const shape = <T>(
  tool: ToolName,
  path: string,
  fields: Record<FieldsOf<ElementOf<T>>, true | Hidden>
): NestedShape => ({ tool, path, fields })

type Ready = Extract<ForecastResult, { blocked: false }>

/**
 * Every array or object a tool returns, one level down from its result (and
 * the paid invoices inside each set-aside year and each project's invoice
 * preview), with each field it carries.
 * Typed against the app's types, so a new nested field fails the typecheck
 * until it's listed here; tests/mcp-parity.test.ts then checks real tool
 * output carries nothing that isn't. Results built inline in server.ts are
 * written by the tool itself, so aren't listed.
 */
export const NESTED: readonly NestedShape[] = [
  shape<MonthBreakdown[]>("get_forecast", "months", {
    month: true,
    opening: true,
    invoicesLanding: true,
    backstopIn: true,
    otherIn: true,
    contractorBills: true,
    setAsides: true,
    reserveRepaid: true,
    reserveOwedBefore: true,
    reserveOwedAfter: true,
    reserveRepayChosen: true,
    vatPayments: true,
    otherTransfersOut: true,
    runningCosts: true,
    adjustments: true,
    directorPay: true,
    salariesPaid: true,
    salariesPaidOn: true,
    closing: true,
    vatOwed: true,
    holdBack: true,
    holdBackSource: true,
    afterPayout: true,
    setAsideOwedAtPayout: true,
    vatOwedAtPayout: true,
    shortfall: true,
    payout: true,
    takeHomePerDirector: true,
    payoutDate: true,
    addsUp: true,
  }),
  shape<TimelineEvent[]>("get_forecast", "timeline", {
    date: true,
    amount: true,
    type: true,
    label: true,
    projectId: true,
    personId: true,
    source: true,
    actual: true,
    balance: true,
  }),
  shape<BuiltInvoice[]>("get_forecast", "invoices", {
    key: true,
    projectId: true,
    projectName: true,
    status: true,
    linked: true,
    invoiceId: true,
    invoiceNumber: true,
    invoiceDate: true,
    dueDate: true,
    periodStart: true,
    periodEnd: true,
    trackedDays: true,
    forecastDays: true,
    totalDays: true,
    basis: true,
    amount: true,
    contractorCost: true,
    setAside: true,
    total: true,
    totalTax: true,
    outstanding: true,
    source: true,
    hasOverride: true,
    overrideDays: true,
    overrideAmount: true,
    overrideNote: true,
    overrideMaxDays: true,
    capDays: true,
    capped: true,
    clientName: true,
    customId: true,
    customNote: true,
  }),
  shape<ExpectedMoney[]>("get_forecast", "expectedMoney", {
    key: true,
    projectName: true,
    invoiceNumber: true,
    invoiceDate: true,
    dueDate: true,
    status: true,
    amount: true,
    landsOn: true,
    included: true,
    expectedOn: true,
    note: true,
    source: true,
  }),
  shape<BillPlan[]>("get_forecast", "bills", {
    id: true,
    personId: true,
    personName: true,
    issuedOn: true,
    periodStart: true,
    periodEnd: true,
    amount: true,
    dueOn: true,
    payOrder: true,
    plannedPayOn: true,
    status: true,
    paidOn: true,
    paidAmount: true,
    paidSource: true,
    paidByBankTransactionId: true,
    source: true,
    expectedPayOn: true,
  }),
  shape<RunningCostTally>("get_forecast", "runningCosts", {
    average: true,
    averageFromBank: true,
    spent: true,
    forecast: true,
    total: true,
    months: true,
    recurring: true,
    single: true,
  }),
  shape<SetAsideProgress>("get_forecast", "setAsides", {
    since: true,
    owed: true,
    moved: true,
    repaidBorrowing: true,
    stillToMove: true,
    ahead: true,
    byDay: true,
  }),
  shape<SetAsideProgress["byDay"]>("get_forecast", "setAsides.byDay", {
    date: true,
    owed: true,
    stillToMove: true,
  }),
  shape<ReserveWithdrawal[]>("get_forecast", "reserveWithdrawals", {
    sourceId: true,
    date: true,
    amount: true,
    description: true,
    correction: true,
  }),
  shape<CashMonth[]>("get_forecast", "cashHistory", {
    month: true,
    moneyIn: true,
    contractors: true,
    running: true,
    salaries: true,
    other: true,
    setAsides: true,
    fromReserve: true,
    clients: true,
  }),
  shape<InvoicePayment[]>("get_forecast", "invoicePayments", {
    invoiceId: true,
    paidOn: true,
    amount: true,
  }),
  shape<Ready["financialYearStart"]>("get_forecast", "financialYearStart", {
    month: true,
    day: true,
  }),
  shape<ForecastWarning[]>("get_forecast", "warnings", {
    kind: true,
    message: true,
  }),
  shape<AccuracyRow[]>("get_forecast", "accuracy", {
    invoiceId: true,
    invoiceNumber: true,
    projectName: true,
    invoiceDate: true,
    actual: true,
    forecast14: true,
    forecast7: true,
    difference14: true,
    difference7: true,
  }),
  shape<ForecastPageData["unlinkedPayments"]>(
    "get_forecast",
    "unlinkedPayments",
    { bankTransactionId: true, personId: true, date: true, amount: true }
  ),

  shape<SetAsidesPage>("get_set_asides", "", {
    years: true,
    setAsideRate: true,
    progress: true,
  }),
  shape<SetAsideProgress>("get_set_asides", "progress", {
    since: true,
    owed: true,
    moved: true,
    repaidBorrowing: true,
    stillToMove: true,
    ahead: true,
    byDay: true,
  }),
  shape<SetAsideProgress["byDay"]>("get_set_asides", "progress.byDay", {
    date: true,
    owed: true,
    stillToMove: true,
  }),
  shape<PaidYear[]>("get_set_asides", "years", {
    start: true,
    end: true,
    countedFrom: true,
    total: true,
    ctPaid: true,
    invoices: true,
  }),
  shape<PaidInvoice[]>("get_set_asides", "years.invoices", {
    invoiceId: true,
    paidOn: true,
    invoiceNumber: true,
    title: true,
    clientName: true,
    paid: true,
    netAmount: true,
    contractorCost: true,
    profit: true,
    setAside: true,
    partPaid: true,
    noCostMatched: true,
    basis: true,
  }),

  shape<CtPage>("get_corporation_tax", "", {
    years: true,
    owed: true,
    taxReserveBalance: true,
    compare: true,
    setAsideRate: true,
    associatedCompanies: true,
  }),
  shape<CtPage["years"]>("get_corporation_tax", "years", {
    start: true,
    end: true,
    sales: true,
    peopleCosts: true,
    otherCosts: true,
    equipment: true,
    estimate: true,
    setAside: true,
    short: true,
    parts: true,
    ctPaid: true,
    paid: true,
  }),
  shape<CtPage["compare"]>("get_corporation_tax", "compare", {
    bars: true,
    gaps: true,
    reserveOwed: true,
  }),

  shape<InvoicingPage>("get_invoicing", "", {
    today: true,
    projects: true,
    runs: true,
    pastInvoices: true,
  }),
  shape<InvoicingProject[]>("get_invoicing", "projects", {
    projectId: true,
    nextInvoiceDate: true,
    preview: true,
    until: true,
  }),
  shape<InvoicePreview & InvoicingProject["preview"]>(
    "get_invoicing",
    "projects.preview",
    {
      projectId: true,
      projectName: true,
      code: true,
      contactId: true,
      itemCode: true,
      window: true,
      invoiceDate: true,
      dueDate: true,
      invoiceNumber: true,
      lines: true,
      totalDays: true,
      totalGbp: true,
      solidtimeTotalGbp: true,
      differenceGbp: true,
      entries: {
        hidden:
          "The time entry ids the invoice would bill; get_invoicing gives entryCount instead.",
      },
      entryCount: true,
      carriedOver: true,
      warnings: true,
      problems: true,
      fingerprint: true,
    }
  ),
  shape<InvoicingRun[]>("get_invoicing", "runs", {
    id: true,
    createdAt: true,
    projectId: true,
    projectName: true,
    invoiceNumber: true,
    totalGbp: true,
    source: true,
    status: true,
    releasedBecause: true,
    error: true,
    untaggedEntries: true,
    runningTimers: true,
  }),
  shape<InvoicingPastInvoices[]>("get_invoicing", "pastInvoices", {
    projectId: true,
    code: true,
    name: true,
    invoices: true,
  }),
  shape<PastInvoice[]>("get_invoicing", "pastInvoices.invoices", {
    invoiceId: true,
    number: true,
    invoiceDate: true,
    status: true,
    outcome: true,
    pattern: true,
    reason: true,
    invoicedDays: true,
    trackedDays: true,
    decision: true,
    recorded: true,
    heldBy: true,
  }),

  shape<PnlMonth[]>("get_pnl", "months", {
    month: true,
    sales: true,
    peopleCosts: true,
    otherCosts: true,
    profit: true,
    margin: true,
    salesAvg3: true,
    profitAvg3: true,
    asOf: { hidden: "A row's timestamp; get_pnl strips it." },
  }),
  shape<Awaited<ReturnType<typeof getCostsByAccount>>>(
    "get_pnl",
    "costsByAccount",
    { key: true, label: true, group: true, total: true }
  ),

  shape<Awaited<ReturnType<typeof getClientTable>>>("get_clients", "clients", {
    contactId: true,
    name: true,
    invoiced: true,
    invoices: true,
    avgInvoice: true,
    invoicedPrev: true,
    received: true,
    outstanding: true,
    avgDaysToPay: true,
    lastInvoiceDate: true,
    share: true,
    sharePrev: true,
  }),
  shape<Awaited<ReturnType<typeof getClientMonthGrid>>>(
    "get_clients",
    "byMonth",
    { months: true, clients: true }
  ),
  shape<Awaited<ReturnType<typeof getClientMonthGrid>>["clients"]>(
    "get_clients",
    "byMonth.clients",
    { contactId: true, name: true, byMonth: true, total: true }
  ),

  shape<Awaited<ReturnType<typeof getStaffPay>>>("get_staff_pay", "", {
    months: true,
    current: true,
    staff: true,
    monthly: true,
  }),
  shape<StaffMember[]>("get_staff_pay", "staff", {
    key: true,
    name: true,
    byMonth: true,
    total: true,
    firstPaid: true,
    lastPaid: true,
  }),
  shape<Awaited<ReturnType<typeof getStaffPay>>["monthly"]>(
    "get_staff_pay",
    "monthly",
    { month: true, total: true, sales: true, headcount: true }
  ),
]

/** Every app setting: shown by get_settings, or hidden with a reason. */
export const SETTINGS: Record<SettingKey, true | Hidden> = {
  financial_year_start: true,
  ct_set_aside_rate: true,
  hours_per_day: true,
  invoice_day_rounding: true,
  forecast_lookback_days: true,
  forecast_months: true,
  operating_buffer_gbp: true,
  forecast_start_date: true,
  director_monthly_salary_gbp: true,
  bank_account_roles: true,
  vat_liability_account_id: true,
  vat_registered_from: true,
  vat_rate: true,
  ct_associated_companies: true,
  ct_paid_years: true,
  solidtime_token_expires_at: { hidden: "Integration internals." },
}

export const isHidden = (v: unknown): v is Hidden =>
  typeof v === "object" && v !== null && "hidden" in v
