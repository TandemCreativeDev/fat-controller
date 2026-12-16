import { eq } from "drizzle-orm"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

import { db, pool } from "@/db"
import { project } from "@/db/schema"
import { addProject, seedBase } from "./invoice-stub"

const requireDirector = vi.hoisted(() => vi.fn())
vi.mock("@/lib/session", () => ({ requireDirector }))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))

const { saveProject } = await import("@/app/(app)/settings/forecast-actions")

let projectId: string

const save = (fields: Record<string, string>) => {
  const data = new FormData()
  for (const [k, v] of Object.entries({
    id: projectId,
    kind: "client",
    name: "Example Build",
    code: "99-601",
    chargeRateGbp: "400.00",
    invoiceAnchorDate: "2026-06-01",
    invoiceLineSplit: "single",
    invoiceTagTemplate: "{number}",
    active: "on",
    xeroContactId: "",
    endDate: "",
    extraInvoiceDates: "",
    skippedInvoiceDates: "",
    maxDaysPerInvoice: "",
    paymentTermsDays: "30",
    invoiceIntervalDays: "14",
    ...fields,
  }))
    data.set(k, v)
  return saveProject({ ok: true, message: "" }, data)
}

const savedItem = async () =>
  (
    await db
      .select({
        code: project.xeroItemCode,
        paymentTermsDays: project.paymentTermsDays,
      })
      .from(project)
      .where(eq(project.id, projectId))
  )[0]

beforeEach(async () => {
  requireDirector.mockResolvedValue({ id: "director-1" })
  await seedBase(new Date())
  ;({ projectId } = await addProject({
    code: "99-601",
    name: "Example Build",
    anchor: "2026-06-01",
    entryStart: new Date("2026-06-02T09:00:00Z"),
  }))
  await db
    .update(project)
    .set({ xeroItemCode: "GONE" })
    .where(eq(project.id, projectId))
})

afterAll(() => pool.end())

describe("saveProject: the Xero item", () => {
  it("saves another edit when the saved item has left the synced items", async () => {
    expect(
      await save({ xeroItemCode: "GONE", paymentTermsDays: "45" })
    ).toMatchObject({ ok: true })
    expect(await savedItem()).toEqual({ code: "GONE", paymentTermsDays: 45 })
  })

  it("refuses a change to an item that is not synced", async () => {
    await db
      .update(project)
      .set({ xeroItemCode: "DAY" })
      .where(eq(project.id, projectId))

    expect(await save({ xeroItemCode: "GONE" })).toEqual({
      ok: false,
      message: "Item GONE is not in the synced Xero items.",
    })
    expect(await savedItem()).toMatchObject({ code: "DAY" })
  })

  it("still checks the price of a kept item that is synced", async () => {
    await db
      .update(project)
      .set({ xeroItemCode: "DAY" })
      .where(eq(project.id, projectId))

    expect(
      await save({ xeroItemCode: "DAY", chargeRateGbp: "500.00" })
    ).toMatchObject({ ok: false, message: expect.stringContaining("£400.00") })
  })
})
