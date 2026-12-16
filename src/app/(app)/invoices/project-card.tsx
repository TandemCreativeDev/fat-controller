import { ActionForm } from "@/components/action-form"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent } from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { formatAsOf, formatDay, formatDays, formatPence } from "@/lib/format"
import { hoursOf } from "@/lib/invoice"
import type { InvoicingProject } from "@/lib/invoicing-store"

import { createDraftInvoice } from "./actions"
import { Balance } from "./rounding"

const ITEM_SOURCE = {
  project: "set on project",
  last_invoice: "last invoice",
  rate: "matches rate",
} as const

const DIRECTION = {
  nearest: "Nearest",
  up: "Up",
  down: "Down",
} as const

function Figure({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex flex-col">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="font-mono text-sm tabular-nums">{value}</dd>
    </div>
  )
}

const title = (p: InvoicingProject["preview"]) =>
  p.code ? `${p.code} · ${p.projectName}` : p.projectName

function RoundingChoice({ item }: { item: InvoicingProject }) {
  const p = item.preview
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-2 text-sm font-medium">
        Round {formatDays(p.exactDays)} tracked days
        <span className="font-normal text-muted-foreground">
          {" "}
          · rounding so far: <Balance days={item.roundingBalanceDays} />
        </span>
      </legend>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Round</TableHead>
            <TableHead className="text-right">Days</TableHead>
            <TableHead className="text-right">Total</TableHead>
            <TableHead className="text-right">Rounding after</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {p.roundings.map((r) => (
            <TableRow key={r.direction}>
              <TableCell>
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="direction"
                    value={r.direction}
                    defaultChecked={r.direction === item.suggested}
                    className="accent-violet-400"
                  />
                  {DIRECTION[r.direction]}
                  {r.direction === item.suggested && (
                    <Badge variant="outline">Suggested</Badge>
                  )}
                </label>
              </TableCell>
              <TableCell className="text-right font-mono tabular-nums">
                {formatDays(r.totalDays)}
              </TableCell>
              <TableCell className="text-right font-mono tabular-nums">
                {formatPence(r.totalGbp)}
              </TableCell>
              <TableCell className="text-right">
                <Balance days={item.balanceAfterDays[r.direction]} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </fieldset>
  )
}

/** A project with time to bill: what the invoice would hold, and how to round it. */
export function ProjectCard({ item }: { item: InvoicingProject }) {
  const p = item.preview
  const blocked = p.problems.length > 0
  const allTime = new Date(p.window.from).getTime() === 0
  return (
    <Card>
      <CardContent className="flex flex-col gap-4">
        <header className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-heading text-lg font-semibold">{title(p)}</h2>
          <p className="text-sm text-muted-foreground">
            {item.nextInvoiceDate
              ? `Next invoice date ${formatDay(item.nextInvoiceDate)}`
              : "No invoice date coming"}
          </p>
        </header>

        {item.missed && (
          <Alert variant="destructive">
            <AlertTitle>
              Due {formatDay(item.missed.invoiceDate)}, not created
            </AlertTitle>
            <AlertDescription>{item.missed.reason}</AlertDescription>
          </Alert>
        )}
        {blocked && (
          <Alert variant="destructive">
            <AlertTitle>Cannot create an invoice yet</AlertTitle>
            <AlertDescription>
              <ul className="list-disc pl-4">
                {p.problems.map((x) => (
                  <li key={x.kind}>{x.message}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}
        {p.warnings.length > 0 && (
          <Alert>
            <AlertTitle>Worth knowing</AlertTitle>
            <AlertDescription>
              <ul className="list-disc pl-4">
                {p.warnings.map((w) => (
                  <li key={w.kind}>{w.message}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}

        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          <Figure label="Invoice number" value={p.invoiceNumber ?? "–"} />
          <Figure
            label="Xero item"
            value={
              p.itemCode && p.itemSource
                ? `${p.itemCode} (${ITEM_SOURCE[p.itemSource]})`
                : "–"
            }
          />
          <Figure label="Due" value={formatDay(p.dueDate)} />
          <Figure
            label="Rate"
            value={p.lines[0] ? formatPence(p.lines[0].unitPriceGbp) : "–"}
          />
          <Figure
            label="Solidtime total"
            value={
              p.solidtimeTotalGbp ? formatPence(p.solidtimeTotalGbp) : "No rate"
            }
          />
        </dl>

        {p.lines.length > 1 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Line</TableHead>
                <TableHead className="text-right">Hours</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {p.lines.map((l, i) => (
                <TableRow key={i}>
                  <TableCell>{l.description}</TableCell>
                  <TableCell className="text-right font-mono tabular-nums">
                    {hoursOf(l.seconds)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}

        <p className="text-xs text-muted-foreground">
          {allTime
            ? "All time up to "
            : `Time from ${formatAsOf(new Date(p.window.from))} to `}
          {formatAsOf(new Date(p.window.to))}, {p.entryCount}{" "}
          {p.entryCount === 1 ? "entry" : "entries"}
          {p.carriedOver > 0 &&
            `, with ${p.carriedOver} carried over from before the last invoice`}
          .
        </p>

        <ActionForm
          action={createDraftInvoice}
          submit="Create draft invoice"
          disabled={blocked}
          confirm={`Create draft invoice ${p.invoiceNumber ?? ""} in Xero, rounded as chosen? You review and send it there.`}
        >
          <RoundingChoice item={item} />
          <input type="hidden" name="projectId" value={p.projectId} />
          <input type="hidden" name="until" value={item.until} />
          <input type="hidden" name="fingerprint" value={p.fingerprint} />
        </ActionForm>
      </CardContent>
    </Card>
  )
}

/** Projects with no time to bill, in one compact list. */
export function NothingToBill({ items }: { items: InvoicingProject[] }) {
  if (items.length === 0) return null
  return (
    <Card>
      <CardContent className="flex flex-col gap-2">
        <h2 className="font-heading text-base font-semibold">
          Nothing to bill yet
        </h2>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Project</TableHead>
              <TableHead>Next invoice date</TableHead>
              <TableHead className="text-right">Rounding so far</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((item) => (
              <TableRow key={item.projectId}>
                <TableCell>{title(item.preview)}</TableCell>
                <TableCell>
                  {item.nextInvoiceDate ? formatDay(item.nextInvoiceDate) : "–"}
                </TableCell>
                <TableCell className="text-right">
                  <Balance days={item.roundingBalanceDays} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  )
}
