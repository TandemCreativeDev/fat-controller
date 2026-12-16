import { ActionForm } from "@/components/action-form"
import { Field, SelectField } from "@/components/form-fields"
import { PageHeader } from "@/components/page-header"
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
import {
  getInvoicing,
  type InvoicingPastInvoices,
  type InvoicingProject,
  type InvoicingRun,
  type PastInvoice,
} from "@/lib/invoicing-store"
import { requireDirector } from "@/lib/session"
import {
  createDraftInvoice,
  resolvePastInvoice,
  retryTags,
  undoPastInvoice,
} from "./actions"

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

const OUTCOME = {
  matched: "Matched",
  skipped: "Skipped",
  flagged: "Flagged",
  resolved: "Resolved",
  recorded: "Made here",
} as const

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="font-mono text-sm tabular-nums">{value}</dd>
    </div>
  )
}

const ITEM_SOURCE = {
  project: "set on project",
  last_invoice: "last invoice",
  rate: "matches rate",
} as const

function ProjectCard({ item }: { item: InvoicingProject }) {
  const p = item.preview
  const blocked = p.problems.length > 0
  const allTime = new Date(p.window.from).getTime() === 0
  return (
    <Card>
      <CardContent className="flex flex-col gap-4">
        <header className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-heading text-lg font-semibold">
            {p.code ? `${p.code} · ${p.projectName}` : p.projectName}
          </h2>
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

        {p.lines.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Line</TableHead>
                <TableHead className="text-right">Days</TableHead>
                <TableHead className="text-right">Rate</TableHead>
                <TableHead className="text-right">Total</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {p.lines.map((l, i) => (
                <TableRow key={i}>
                  <TableCell>{l.description}</TableCell>
                  <TableCell className="text-right font-mono tabular-nums">
                    {formatDays(l.days)}
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">
                    {formatPence(l.unitPriceGbp)}
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">
                    {formatPence(l.totalGbp)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}

        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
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
          <Figure label="Days" value={formatDays(p.totalDays)} />
          <Figure label="Invoice total" value={formatPence(p.totalGbp)} />
          <Figure
            label="Solidtime total"
            value={
              p.solidtimeTotalGbp ? formatPence(p.solidtimeTotalGbp) : "No rate"
            }
          />
          <Figure
            label="Difference"
            value={p.differenceGbp ? formatPence(p.differenceGbp) : "–"}
          />
        </dl>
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
          confirm={`Create draft invoice ${p.invoiceNumber ?? ""} for ${formatPence(p.totalGbp)} in Xero? You review and send it there.`}
        >
          <input type="hidden" name="projectId" value={p.projectId} />
          <input type="hidden" name="until" value={item.until} />
          <input type="hidden" name="fingerprint" value={p.fingerprint} />
        </ActionForm>
      </CardContent>
    </Card>
  )
}

function RunsTable({ runs }: { runs: InvoicingRun[] }) {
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

function PastInvoices({ project }: { project: InvoicingPastInvoices }) {
  const open = project.invoices.filter(
    (i) => i.outcome === "flagged" || i.outcome === "resolved"
  )
  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        <h3 className="font-heading text-base font-semibold">
          {project.code} · {project.name}
        </h3>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Invoice</TableHead>
              <TableHead>Date</TableHead>
              <TableHead>Outcome</TableHead>
              <TableHead className="text-right">Invoiced days</TableHead>
              <TableHead className="text-right">Tracked days</TableHead>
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
                  {i.trackedDays ? formatDays(i.trackedDays) : "–"}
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
          <div
            key={i.invoiceId}
            className="flex flex-col gap-2 border-t border-border pt-3"
          >
            <p className="text-sm font-medium">
              {i.outcome === "resolved" ? "Change" : "Settle"} {i.number}
            </p>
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
        ))}
      </CardContent>
    </Card>
  )
}

export default async function InvoicesPage() {
  await requireDirector()
  const data = await getInvoicing()
  const pastWithInvoices = data.pastInvoices.filter(
    (p) => p.invoices.length > 0
  )

  return (
    <div className="flex flex-col gap-6 md:gap-8">
      <PageHeader
        title="Invoices"
        lede="Draft invoices for each project's time, created in Xero on each invoice date or by hand. You review and send them in Xero."
      />

      <section className="flex flex-col gap-4">
        <h2 className="font-heading text-xl font-semibold">Ready to invoice</h2>
        {data.projects.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No active client projects.
          </p>
        )}
        {data.projects.map((item) => (
          <ProjectCard key={item.projectId} item={item} />
        ))}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="font-heading text-xl font-semibold">Past runs</h2>
        <RunsTable runs={data.runs} />
      </section>

      <section id="past-invoices" className="flex flex-col gap-3">
        <h2 className="font-heading text-xl font-semibold">Past invoices</h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Every invoice in Xero under a project code, and the tracked time it
          billed. One that cannot be matched is flagged until you settle it.
        </p>
        {pastWithInvoices.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No invoices under a project code yet.
          </p>
        )}
        {pastWithInvoices.map((p) => (
          <PastInvoices key={p.projectId} project={p} />
        ))}
      </section>
    </div>
  )
}
