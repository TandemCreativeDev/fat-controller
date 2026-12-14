import { ActionForm } from "@/components/action-form"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { formatAsOf, formatPence } from "@/lib/format"
import type { InvoicingRun } from "@/lib/invoicing-store"

import { retryTags } from "./actions"

const SOURCE = {
  scheduled: "Scheduled",
  manual: "By hand",
  reconciled: "Matched from Xero",
} as const

const STATUS = {
  pending: "Pending",
  created: "Draft created",
  tagged: "Draft created, tagged",
  failed: "Failed",
  released: "Released",
} as const

/** Every invoice the app made or recorded, newest first. */
export function RunsTable({ runs }: { runs: InvoicingRun[] }) {
  if (runs.length === 0)
    return <p className="text-sm text-muted-foreground">No invoice runs yet.</p>
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Date</TableHead>
          <TableHead>Project</TableHead>
          <TableHead>Invoice</TableHead>
          <TableHead className="text-right">Total</TableHead>
          <TableHead>Source</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Error</TableHead>
          <TableHead className="text-right">Untagged</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.map((r) => (
          <TableRow key={r.id}>
            <TableCell>{formatAsOf(new Date(r.createdAt))}</TableCell>
            <TableCell>{r.projectName}</TableCell>
            <TableCell>{r.invoiceNumber ?? "–"}</TableCell>
            <TableCell className="text-right font-mono tabular-nums">
              {formatPence(r.totalGbp)}
            </TableCell>
            <TableCell>{SOURCE[r.source]}</TableCell>
            <TableCell className="whitespace-normal">
              {r.releasedBecause
                ? `Released: ${r.releasedBecause} in Xero`
                : STATUS[r.status]}
              {r.runningTimers.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  Left out a running timer:{" "}
                  {r.runningTimers
                    .map(
                      (t) => `${t.name} since ${formatAsOf(new Date(t.since))}`
                    )
                    .join(", ")}
                </p>
              )}
            </TableCell>
            <TableCell className="max-w-64 whitespace-normal text-destructive">
              {r.error}
            </TableCell>
            <TableCell className="text-right">
              {r.untaggedEntries > 0 ? (
                <div className="flex items-center justify-end gap-2">
                  <span className="font-mono tabular-nums">
                    {r.untaggedEntries}
                  </span>
                  <ActionForm
                    action={retryTags}
                    submit="Retry tags"
                    variant="outline"
                    className="flex-row"
                  >
                    <input type="hidden" name="runId" value={r.id} />
                  </ActionForm>
                </div>
              ) : (
                "–"
              )}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}
