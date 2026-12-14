import { PageHeader } from "@/components/page-header"
import { SectionTabs } from "@/components/section-tabs"
import { getInvoicing } from "@/lib/invoicing-store"
import { requireDirector } from "@/lib/session"

import { PastInvoices } from "./past-invoices"
import { NothingToBill, ProjectCard } from "./project-card"
import { RunsTable } from "./runs-table"

const TABS = [
  { key: "draft", label: "To invoice", href: "/invoices" },
  { key: "runs", label: "Drafts made", href: "/invoices?tab=runs" },
  { key: "past", label: "Past invoices", href: "/invoices?tab=past" },
] as const
type TabKey = (typeof TABS)[number]["key"]

export default async function InvoicesPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string }>
}) {
  await requireDirector()
  const { tab: requested } = await searchParams
  const tab: TabKey = TABS.find((t) => t.key === requested)?.key ?? "draft"
  const data = await getInvoicing()

  const toBill = data.projects.filter((p) => p.preview.entryCount > 0)
  const idle = data.projects.filter((p) => p.preview.entryCount === 0)
  const flagged = (p: (typeof data.pastInvoices)[number]) =>
    p.invoices.filter((i) => i.outcome === "flagged").length
  const toSettle = data.pastInvoices.reduce((n, p) => n + flagged(p), 0)
  const past = data.pastInvoices
    .filter((p) => p.invoices.length > 0)
    .sort((a, b) => flagged(b) - flagged(a))

  return (
    <div className="flex flex-col gap-6 md:gap-8">
      <PageHeader
        title="Invoices"
        lede="Draft invoices for each project's time, created in Xero on each invoice date or by hand. You review and send them in Xero."
      />
      <SectionTabs
        label="Invoice sections"
        active={tab}
        tabs={TABS.map((t) => ({
          ...t,
          label:
            t.key === "past" && toSettle > 0
              ? `${t.label} · ${toSettle} to settle`
              : t.label,
        }))}
      />

      {tab === "draft" && (
        <section className="flex flex-col gap-4">
          {data.projects.length === 0 && (
            <p className="text-sm text-muted-foreground">
              No active client projects.
            </p>
          )}
          {data.projects.length > 0 && toBill.length === 0 && (
            <p className="text-sm text-muted-foreground">
              No project has unbilled time.
            </p>
          )}
          {toBill.map((item) => (
            <ProjectCard key={item.projectId} item={item} />
          ))}
          <NothingToBill items={idle} />
        </section>
      )}

      {tab === "runs" && (
        <section className="flex flex-col gap-3">
          <p className="max-w-2xl text-sm text-muted-foreground">
            Every draft the app made, by hand or on an invoice date, and those
            matched from Xero.
          </p>
          <RunsTable runs={data.runs} />
        </section>
      )}

      {tab === "past" && (
        <section className="flex flex-col gap-3">
          <p className="max-w-2xl text-sm text-muted-foreground">
            Every invoice in Xero under a project code, the tracked time it
            billed and what rounding left unbilled. One that cannot be matched
            is flagged until you settle it.
          </p>
          {past.length === 0 && (
            <p className="text-sm text-muted-foreground">
              No invoices under a project code yet.
            </p>
          )}
          {past.map((p) => (
            <PastInvoices key={p.projectId} project={p} />
          ))}
        </section>
      )}
    </div>
  )
}
