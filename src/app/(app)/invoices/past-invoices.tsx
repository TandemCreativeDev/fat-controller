import { ActionForm } from "@/components/action-form"
import { Field, SelectField } from "@/components/form-fields"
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
import { formatDay, formatDays } from "@/lib/format"
import type { InvoicingPastInvoices, PastInvoice } from "@/lib/invoicing-store"

import { resolvePastInvoice, undoPastInvoice } from "./actions"
import { Balance } from "./rounding"

const OUTCOME = {
  matched: "Matched",
  skipped: "Skipped",
  flagged: "Flagged",
  resolved: "Resolved",
  recorded: "Made here",
} as const

function ResolveForm({ invoice }: { invoice: PastInvoice }) {
  return (
    <ActionForm action={resolvePastInvoice} submit="Settle" variant="outline">
      <input type="hidden" name="invoiceId" value={invoice.invoiceId} />
      <div className="grid gap-2 sm:grid-cols-3">
        <SelectField
          id={`kind-${invoice.invoiceId}`}
          name="kind"
          label="It billed"
          defaultValue="window"
          options={[
            { value: "window", label: "Time within these dates" },
            { value: "lump_sum", label: "A lump sum" },
            { value: "skip", label: "No tracked time" },
          ]}
        />
        <Field
          id={`from-${invoice.invoiceId}`}
          name="from"
          label="From"
          type="date"
        />
        <Field
          id={`to-${invoice.invoiceId}`}
          name="to"
          label="To"
          type="date"
        />
      </div>
      <label className="flex items-center gap-2 text-sm text-muted-foreground">
        <input type="checkbox" name="force" />
        Accept anyway, even if the tracked days don&apos;t match
      </label>
    </ActionForm>
  )
}

/** A project's past Xero invoices, how each matched its time, and the rounding each left. */
export function PastInvoices({ project }: { project: InvoicingPastInvoices }) {
  const open = project.invoices.filter(
    (i) => i.outcome === "flagged" || i.outcome === "resolved"
  )
  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        <header className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="font-heading text-base font-semibold">
            {project.code} · {project.name}
          </h3>
          <p className="text-sm text-muted-foreground">
            Rounding so far: <Balance days={project.roundingBalanceDays} />
          </p>
        </header>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Invoice</TableHead>
              <TableHead>Date</TableHead>
              <TableHead>Outcome</TableHead>
              <TableHead className="text-right">Invoiced days</TableHead>
              <TableHead className="text-right">Tracked days</TableHead>
              <TableHead className="text-right">Rounding</TableHead>
              <TableHead>Why</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {project.invoices.map((i) => (
              <TableRow key={i.invoiceId}>
                <TableCell>{i.number}</TableCell>
                <TableCell>
                  {i.invoiceDate ? formatDay(i.invoiceDate) : "–"}
                </TableCell>
                <TableCell>
                  <Badge
                    variant={
                      i.outcome === "flagged" || i.heldBy
                        ? "destructive"
                        : "outline"
                    }
                  >
                    {i.heldBy ? "Not recorded" : OUTCOME[i.outcome]}
                  </Badge>
                </TableCell>
                <TableCell className="text-right font-mono tabular-nums">
                  {i.invoicedDays ? formatDays(i.invoicedDays) : "–"}
                </TableCell>
                <TableCell className="text-right font-mono tabular-nums">
                  {i.exactDays ? formatDays(i.exactDays) : "–"}
                </TableCell>
                <TableCell className="text-right">
                  {i.roundingDays ? <Balance days={i.roundingDays} /> : "–"}
                </TableCell>
                <TableCell className="max-w-72 whitespace-normal">
                  {i.heldBy
                    ? `Matched, but its time is already on ${i.heldBy} in the ledger.`
                    : i.reason}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {open.map((i) => (
          <details
            key={i.invoiceId}
            open={i.outcome === "flagged"}
            className="group border-t border-border pt-3"
          >
            <summary className="cursor-pointer text-sm font-medium">
              {i.outcome === "resolved" ? "Change" : "Settle"} {i.number}
            </summary>
            <div className="mt-2 flex flex-col gap-2">
              <ResolveForm invoice={i} />
              {i.outcome === "resolved" && (
                <ActionForm
                  action={undoPastInvoice}
                  submit={`Undo settling ${i.number}`}
                  variant="ghost"
                  className="self-start"
                >
                  <input type="hidden" name="invoiceId" value={i.invoiceId} />
                </ActionForm>
              )}
            </div>
          </details>
        ))}
      </CardContent>
    </Card>
  )
}
