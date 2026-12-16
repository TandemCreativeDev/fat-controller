import Link from "next/link"

import { PageHeader } from "@/components/page-header"
import { Card, CardContent } from "@/components/ui/card"
import { getSetAsidesPage } from "@/lib/ct-store"
import type { SetAsideProgress } from "@/lib/forecast"
import {
  formatDay,
  formatMonth,
  formatPence,
  formatPercent,
} from "@/lib/format"
import { requireDirector } from "@/lib/session"
import { PaidInvoices } from "./paid-invoices"

export default async function SetAsidesPage() {
  await requireDirector()
  const data = await getSetAsidesPage()

  const header = (
    <PageHeader
      title="Set-asides"
      lede="What to move to the tax reserve as each invoice is paid."
    />
  )

  if (!data)
    return (
      <div className="flex flex-col gap-8">
        {header}
        <Card>
          <CardContent className="text-sm">
            This needs the forecast set up first.{" "}
            <Link href="/forecast" className="underline">
              Go to the forecast
            </Link>
            .
          </CardContent>
        </Card>
      </div>
    )

  return (
    <div className="flex flex-col gap-4 md:gap-8">
      {header}
      <p className="max-w-2xl text-sm text-muted-foreground">
        Worked out for each paid invoice: {formatPercent(data.setAsideRate)}{" "}
        (the rate in Settings) × (amount before VAT − contractor cost).
        Transfers to the reserve aren&apos;t matched one by one: together they
        cover the oldest set-asides first, so moving a little more or less than
        shown is fine and the difference carries forward. The rule leaves out
        salaries, running costs and other income such as bank interest, so
        it&apos;s a running guide, not the tax bill: see{" "}
        <Link href="/corporation-tax" className="underline underline-offset-4">
          Corporation tax
        </Link>{" "}
        for what each year owes.
      </p>
      <Progress progress={data.progress} />
      {data.years.some((y) => y.invoices.some((i) => i.basis === "dates")) && (
        <p className="max-w-2xl text-sm text-muted-foreground">
          Invoices marked &ldquo;Worked out by dates&rdquo; have no record of
          the time entries they billed, so their days and contractor cost come
          from the dates between invoices. See{" "}
          <Link
            href="/invoices#past-invoices"
            className="underline underline-offset-4"
          >
            Past invoices
          </Link>{" "}
          for why, and to settle any that were flagged.
        </p>
      )}
      {data.years.length === 0 && (
        <p className="text-sm text-muted-foreground">No paid invoices yet.</p>
      )}
      {data.years.map((y) => (
        <section
          key={y.start}
          className="flex w-full min-w-0 flex-col gap-4 rounded-lg border border-border bg-muted/40 p-3 md:p-4"
        >
          <header className="flex flex-wrap items-end justify-between gap-2 border-b border-border pb-3">
            <h2 className="font-heading text-base font-semibold">
              Financial year {formatMonth(y.start)} – {formatMonth(y.end)}
            </h2>
            <p className="text-right text-xs font-medium tracking-wide uppercase">
              To move at {formatPercent(data.setAsideRate)}
              <span className="block font-mono text-2xl font-semibold tracking-normal normal-case tabular-nums">
                {formatPence(y.total)}
              </span>
            </p>
            {y.countedFrom && (
              <p className="w-full text-xs text-muted-foreground">
                Invoices counted from {formatDay(y.countedFrom)}.
              </p>
            )}
          </header>
          <PaidInvoices year={y} progress={data.progress} />
        </section>
      ))}
    </div>
  )
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
        {label}
      </span>
      <span className="font-mono text-2xl font-semibold tabular-nums">
        {value}
      </span>
    </div>
  )
}

/** What's owed on landed money since the forecast start, against what has moved. */
function Progress({ progress: p }: { progress: SetAsideProgress }) {
  const toMove = Number(p.stillToMove) > 0
  const ahead = Number(p.ahead) > 0
  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-x-10 gap-y-3">
          <Figure label="Owed" value={formatPence(p.owed)} />
          <Figure label="Moved" value={formatPence(p.moved)} />
          {toMove ? (
            <Figure label="Still to move" value={formatPence(p.stillToMove)} />
          ) : (
            <Figure
              label={ahead ? "Ahead" : "Still to move"}
              value={formatPence(ahead ? p.ahead : "0")}
            />
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          Since {formatDay(p.since)}, on money that has landed.
          {Number(p.repaidBorrowing) > 0 &&
            ` ${formatPence(p.repaidBorrowing)} of what moved paid back money borrowed from the reserve.`}
          {ahead && " What's ahead counts towards the next set-aside."}
        </p>
      </CardContent>
    </Card>
  )
}
