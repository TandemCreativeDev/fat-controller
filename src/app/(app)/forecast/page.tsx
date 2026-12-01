import Link from "next/link"
import { redirect } from "next/navigation"

import { ActionForm } from "@/components/action-form"
import { BalanceLine, MonthlyBars } from "@/components/charts"
import {
  MonthPane,
  MonthProvider,
  MonthSwipe,
  MonthSwitcher,
} from "@/components/month-context"
import { SectionTabs } from "@/components/section-tabs"
import { Field } from "@/components/form-fields"
import { PageHeader } from "@/components/page-header"
import { StatTile } from "@/components/stat-tile"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { buttonVariants } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { accuracySummary, breakdownText, forecastCharts } from "@/lib/forecast"
import { payoutBuckets } from "@/lib/forecast-buckets"
import {
  billBuckets,
  earlierMonths,
  overviewBuckets,
  timelineView,
} from "@/lib/forecast-views"
import { getForecastPage, type ForecastPageData } from "@/lib/forecast-store"
import {
  formatDay,
  formatDayShort,
  formatMoney,
  formatPence,
  formatPercent,
} from "@/lib/format"
import { requireDirector } from "@/lib/session"
import { cn } from "@/lib/utils"
import { warningLink } from "@/lib/warning-links"
import {
  clearManualBalance,
  saveManualBalance,
  setReserveCorrection,
} from "./actions"
import { BillsBuckets } from "./bills-buckets"
import { AdjustmentsTable } from "./cash-tables"
import { EarlierMonthCard, OverviewBucketCard } from "./overview-buckets"
import { CopyButton } from "./copy-button"
import { MoneyInBuckets } from "./money-in-buckets"
import { RunningCosts } from "./running-costs"
import { Timeline } from "./timeline"

const TABS = [
  { key: "overview", label: "Overview" },
  { key: "money-in", label: "Money in" },
  { key: "bills", label: "Bills and cash" },
  { key: "running-costs", label: "Running costs" },
  { key: "timeline", label: "Timeline" },
  { key: "accuracy", label: "Accuracy" },
] as const
type TabKey = (typeof TABS)[number]["key"]

function Tabs({ tab }: { tab: TabKey }) {
  return (
    <SectionTabs
      label="Forecast sections"
      active={tab}
      tabs={TABS.map((t) => ({
        key: t.key,
        label: t.label,
        href: t.key === "overview" ? "/forecast" : `/forecast?tab=${t.key}`,
      }))}
    />
  )
}

function Setup({ setup }: { setup: ForecastPageData["setup"] }) {
  const steps = [
    {
      done: setup.solidtimeConfigured,
      text: "Set the three SOLIDTIME_ environment variables, then run a sync.",
      href: "/settings",
    },
    {
      done: setup.operatingAccountSet,
      text: "Tag your bank accounts as operating or tax reserve.",
      href: "/settings/accounts",
    },
    {
      done: setup.startDateSet,
      text: "Set the forecast start date.",
      href: "/settings/rules",
    },
  ]
  return (
    <Card>
      <CardHeader>
        <CardTitle>Finish setting up the forecast</CardTitle>
        <CardDescription>
          Then add your projects and people, and run a sync.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="flex flex-col gap-2 text-sm">
          {steps.map((s) => (
            <li key={s.text}>
              {s.done ? "Done: " : "To do: "}
              <Link href={s.href} className="underline">
                {s.text}
              </Link>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  )
}

function Warnings({ warnings }: { warnings: ForecastPageData["warnings"] }) {
  if (warnings.length === 0) return null
  const serious = warnings.some(
    (w) => w.kind === "reconciliation" || w.kind === "breakdown"
  )
  return (
    <Alert variant={serious ? "destructive" : "default"}>
      <AlertDescription>
        <details open={serious}>
          <summary className="cursor-pointer font-medium text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
            {warnings.length} {warnings.length === 1 ? "thing" : "things"} to
            check
          </summary>
          <ul className="mt-2 flex list-disc flex-col gap-1 pl-5">
            {warnings.map((w, i) => {
              const link = warningLink(w.kind)
              return (
                <li key={i}>
                  {w.message}
                  {link && (
                    <>
                      {" "}
                      <Link
                        href={link.href}
                        className="font-medium whitespace-nowrap text-foreground underline underline-offset-2"
                      >
                        {link.label}
                      </Link>
                    </>
                  )}
                </li>
              )
            })}
          </ul>
        </details>
      </AlertDescription>
    </Alert>
  )
}

/** What's borrowed from the reserve, opening to each withdrawal so a correction can be marked. */
function BorrowedTile({ result }: { result: Ready["result"] }) {
  const withdrawals = [...result.reserveWithdrawals].reverse()
  return (
    <Card size="sm" className="px-5 py-4 max-md:col-span-2">
      <details className="group">
        <summary className="flex cursor-pointer list-none flex-col gap-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
          <span className="text-xs font-semibold tracking-[0.08em] text-muted-foreground uppercase">
            Borrowed from reserve
          </span>
          <span className="font-heading text-2xl font-semibold tracking-[-0.03em] tabular-nums">
            {formatPence(result.reserveOwed)}
          </span>
          <span className="text-sm text-muted-foreground">
            Taken out and not paid back yet ·{" "}
            <span className="underline group-open:hidden">
              {withdrawals.length} withdrawals
            </span>
            <span className="hidden underline group-open:inline">Hide</span>
          </span>
        </summary>
        <div className="mt-3 flex flex-col gap-2 border-t border-border pt-3">
          <p className="text-xs text-muted-foreground">
            Mark a withdrawal as a correction if it undid a transfer in, such as
            a mistake put straight back. It then doesn&apos;t count as borrowed.
          </p>
          {withdrawals.length === 0 && (
            <p className="text-sm text-muted-foreground">No withdrawals.</p>
          )}
          <ul className="flex flex-col divide-y divide-border">
            {withdrawals.map((w) => (
              <li
                key={w.sourceId}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <div className="min-w-0 text-sm">
                  <span className="tabular-nums">{formatDay(w.date)}</span>{" "}
                  <span
                    className={cn(
                      "font-mono tabular-nums",
                      w.correction && "text-muted-foreground line-through"
                    )}
                  >
                    {formatPence(w.amount)}
                  </span>
                  {w.description && (
                    <span className="block text-xs text-muted-foreground">
                      {w.description}
                    </span>
                  )}
                </div>
                <ActionForm
                  action={setReserveCorrection}
                  submit={
                    w.correction ? "Correction ✓ (undo)" : "Mark as correction"
                  }
                  variant={w.correction ? "ghost" : "outline"}
                >
                  <input type="hidden" name="sourceId" value={w.sourceId} />
                  <input
                    type="hidden"
                    name="correction"
                    value={w.correction ? "false" : "true"}
                  />
                </ActionForm>
              </li>
            ))}
          </ul>
        </div>
      </details>
    </Card>
  )
}

/** Today's balances as Xero last reported them. */
function CurrentBalances({ data }: { data: Ready }) {
  const synced = data.lastXeroSync
    ? `From Xero, synced ${formatDay(data.lastXeroSync)}`
    : "From Xero"
  const tile = (label: string, amount: string | null) => (
    <StatTile
      label={label}
      value={amount === null ? "None" : formatPence(amount)}
      sub={amount === null ? "No balance from Xero yet" : synced}
    />
  )
  return (
    <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
      {tile("Current account", data.xeroClosing)}
      {tile("Tax reserve", data.taxReserveBalance)}
      <BorrowedTile result={data.result} />
    </div>
  )
}

function BalanceCard({
  result,
  className,
}: {
  result: Ready["result"]
  className?: string
}) {
  const charts = forecastCharts(result)
  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle>Cash in the main account</CardTitle>
        <CardDescription>
          End-of-day balance: solid up to today, dashed for the forecast. It
          should fall to about the buffer at each month-end take-home; below
          zero means a shortfall.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <BalanceLine
          today={charts.today}
          className="max-md:h-45"
          data={charts.balance.map((d) => ({
            ...d,
            label: formatDayShort(d.date),
          }))}
        />
      </CardContent>
    </Card>
  )
}

function OverviewTab({ data }: { data: Ready }) {
  const { result } = data
  const earlier = earlierMonths(result, formatMoney)
  return (
    <>
      <BalanceCard
        result={result}
        // It shows last on mobile but comes first in the page, so the browser mustn't
        // hold it still when something above it opens.
        className="max-md:order-last max-md:[overflow-anchor:none]"
      />
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <CardTitle>Take-home by month</CardTitle>
            <CardDescription>
              By cash: money as it lands in and leaves the bank.
            </CardDescription>
          </div>
          <CopyButton text={breakdownText(result.months)} />
        </CardHeader>
        <CardContent className="flex flex-col gap-4 max-md:px-2">
          <MonthSwipe className="grid items-start gap-4 lg:grid-cols-3">
            {overviewBuckets(result, formatMoney).map((b) => (
              <MonthPane key={b.month} month={b.month}>
                <OverviewBucketCard bucket={b} />
              </MonthPane>
            ))}
          </MonthSwipe>
          {earlier.length > 0 && (
            <details className="border-t border-border pt-3">
              <summary className="cursor-pointer text-sm font-medium focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
                Earlier months ({earlier.length})
              </summary>
              <div className="grid items-start gap-3 pt-3 sm:grid-cols-2 lg:grid-cols-4">
                {earlier.map((m) => (
                  <EarlierMonthCard key={m.month} month={m} />
                ))}
              </div>
            </details>
          )}
        </CardContent>
      </Card>
    </>
  )
}

function MoneyInTab({ data }: { data: Ready }) {
  const { months, later } = payoutBuckets(data.result, formatMoney)
  return <MoneyInBuckets months={months} later={later} />
}

function BillsTab({ data }: { data: Ready }) {
  const { result } = data
  const contractors = data.people.filter((p) => p.kind === "contractor")
  return (
    <>
      <BillsBuckets
        buckets={billBuckets(result)}
        payments={data.unlinkedPayments}
        contractors={contractors}
      />
      <Card>
        <CardHeader>
          <CardTitle>Bank balance</CardTitle>
          <CardDescription>
            {data.xeroClosing !== null
              ? `Xero says ${formatPence(data.xeroClosing)}. `
              : ""}
            Enter today&apos;s real balance if Xero is behind.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-end gap-3">
          {data.operatingAccountId && (
            <ActionForm
              action={saveManualBalance}
              submit="Save balance"
              variant="outline"
              className="flex-row flex-wrap items-end"
            >
              <input
                type="hidden"
                name="accountId"
                value={data.operatingAccountId}
              />
              <Field
                name="closingGbp"
                label="Balance today (£)"
                inputMode="decimal"
                className="w-40"
                defaultValue={data.manualBalance ?? ""}
                required
              />
            </ActionForm>
          )}
          {data.manualBalance !== null && (
            <ActionForm
              action={clearManualBalance}
              submit="Clear"
              variant="ghost"
            />
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Adjustments</CardTitle>
          <CardDescription>
            One-off items outside the contractor model. They never change
            set-asides.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <AdjustmentsTable rows={data.adjustments} />
        </CardContent>
      </Card>
    </>
  )
}

function TimelineTab({ data }: { data: Ready }) {
  const { result } = data
  return (
    <>
      <BalanceCard result={result} />
      <Card>
        <CardHeader>
          <CardTitle>Every cash event</CardTitle>
          <CardDescription>
            <span className="max-md:hidden">Hover</span>
            <span className="md:hidden">Tap</span> a chip to see the events
            inside it. Hidden events still count towards the balance.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Timeline view={timelineView(result)} today={result.today} />
        </CardContent>
      </Card>
    </>
  )
}

function AccuracyTab({ data }: { data: Ready }) {
  const summary = accuracySummary(data.accuracy)
  if (summary.compared === 0)
    return (
      <Card>
        <CardHeader>
          <CardTitle>No comparisons yet</CardTitle>
          <CardDescription>
            Each daily sync records the forecast. An invoice shows here once one
            was recorded at least 7 days before its date, so this starts to fill
            in about a week after the first sync, as invoices are raised.
          </CardDescription>
        </CardHeader>
      </Card>
    )
  const recent = summary.rows.slice(0, 12).reverse()
  const money = (v: string | null) => (v === null ? "None" : formatPence(v))
  return (
    <>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatTile
          label="Average miss, 7 days before"
          value={formatPercent(summary.averageMiss7)}
          sub={
            summary.lean7 === "over"
              ? "Tends to forecast too high"
              : summary.lean7 === "under"
                ? "Tends to forecast too low"
                : "No lean either way"
          }
          accent
        />
        <StatTile
          label="Average miss, 14 days before"
          value={formatPercent(summary.averageMiss14)}
        />
        <StatTile label="Invoices compared" value={String(summary.compared)} />
      </div>
      <Card>
        <CardHeader>
          <CardTitle>Forecast against actual</CardTitle>
          <CardDescription>The latest invoices, oldest first</CardDescription>
        </CardHeader>
        <CardContent>
          <MonthlyBars
            series={[
              { key: "actual", label: "Actual" },
              { key: "f7", label: "7 days before" },
              { key: "f14", label: "14 days before" },
            ]}
            data={recent.map((r) => ({
              label: r.invoiceNumber ?? formatDayShort(r.invoiceDate),
              actual: Number(r.actual),
              f7: Number(r.forecast7 ?? 0),
              f14: Number(r.forecast14 ?? 0),
            }))}
          />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>By invoice</CardTitle>
          <CardDescription>
            A positive difference means the invoice came in above the forecast.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Invoice</TableHead>
                <TableHead>Date</TableHead>
                <TableHead className="text-right">Actual</TableHead>
                <TableHead className="text-right">7 days before</TableHead>
                <TableHead className="text-right">Difference</TableHead>
                <TableHead className="text-right">14 days before</TableHead>
                <TableHead className="text-right">Difference</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {summary.rows.map((r) => (
                <TableRow key={r.invoiceId}>
                  <TableCell>{r.invoiceNumber}</TableCell>
                  <TableCell className="whitespace-nowrap">
                    {formatDay(r.invoiceDate)}
                  </TableCell>
                  <TableCell className="text-right font-medium tabular-nums">
                    {formatPence(r.actual)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {money(r.forecast7)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {money(r.difference7)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {money(r.forecast14)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {money(r.difference14)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </>
  )
}

type Ready = ForecastPageData & {
  result: Extract<NonNullable<ForecastPageData["result"]>, { blocked: false }>
}

const isReady = (d: ForecastPageData): d is Ready =>
  d.result !== null && !d.result.blocked

export default async function ForecastPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string; month?: string }>
}) {
  await requireDirector()
  const { tab: requested, month } = await searchParams
  // In and out is now part of the Overview: old links still land somewhere useful.
  if (requested === "in-out")
    redirect(month ? `/forecast?month=${month}` : "/forecast")
  const tab: TabKey =
    requested === "money"
      ? "bills"
      : (TABS.find((t) => t.key === requested)?.key ?? "overview")
  const data = await getForecastPage()
  const { result, setup } = data

  const header = (
    <PageHeader
      title="Forecast"
      lede="Take-home per director, from Solidtime hours and Xero's bank data."
      actions={
        <div className="flex w-full min-w-0 flex-wrap items-center gap-3 md:w-auto">
          {isReady(data) && (
            <a
              href="/api/export/forecast-pack"
              className={buttonVariants({ variant: "outline", size: "sm" })}
            >
              Export Markdown
            </a>
          )}
          <div className="w-full min-w-0 md:w-auto">
            <Tabs tab={tab} />
          </div>
        </div>
      }
    />
  )

  if (result?.blocked) {
    return (
      <div className="flex flex-col gap-8">
        {header}
        <Card>
          <CardHeader>
            <CardTitle>The forecast can&apos;t run yet</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            {result.missingDefaultRate.map((name) => (
              <Link key={name} href="/settings/people" className="underline">
                Set a default pay rate for {name}
              </Link>
            ))}
          </CardContent>
        </Card>
      </div>
    )
  }

  if (!isReady(data)) {
    return (
      <div className="flex flex-col gap-8">
        {header}
        <Setup setup={setup} />
      </div>
    )
  }

  return (
    <MonthProvider
      months={data.result.months.map((m) => m.month)}
      initial={month}
    >
      <div className="flex flex-col gap-4 md:gap-8">
        {header}
        <Warnings warnings={data.warnings} />
        {tab === "overview" && <CurrentBalances data={data} />}
        {(tab === "overview" || tab === "money-in" || tab === "bills") && (
          <MonthSwitcher />
        )}
        {tab === "overview" && <OverviewTab data={data} />}
        {tab === "money-in" && <MoneyInTab data={data} />}
        {tab === "bills" && <BillsTab data={data} />}
        {tab === "running-costs" && (
          <RunningCosts tally={data.result.runningCosts} />
        )}
        {tab === "timeline" && <TimelineTab data={data} />}
        {tab === "accuracy" && <AccuracyTab data={data} />}
      </div>
    </MonthProvider>
  )
}
