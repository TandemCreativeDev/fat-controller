import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

import { db, pool } from "@/db"
import { invoiceRun, user } from "@/db/schema"
import { addDays, londonDate } from "@/lib/forecast"
import { resetThrottle } from "@/lib/xero/client"
import {
  addProject,
  resetStubs,
  respond,
  seedBase,
  xeroPosts,
} from "./invoice-stub"

vi.hoisted(() => {
  process.env.SOLIDTIME_API_URL = "https://solidtime.example.com"
  process.env.SOLIDTIME_API_TOKEN = "test-token"
  process.env.SOLIDTIME_ORGANIZATION_ID = "org-1"
})

const requireDirector = vi.hoisted(() => vi.fn())
vi.mock("@/lib/session", () => ({ requireDirector }))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))

const { createDraftInvoice } = await import("@/app/(app)/invoices/actions")
const { previewInvoice } = await import("@/lib/invoice-store")

const stubFetch = vi.fn(async (input: string | URL, init?: RequestInit) =>
  respond(input, init)
)

let projectId: string
const until = new Date()

const form = (fields: Record<string, string>) => {
  const data = new FormData()
  for (const [k, v] of Object.entries(fields)) data.set(k, v)
  return data
}

beforeEach(async () => {
  resetStubs()
  resetThrottle()
  stubFetch.mockClear()
  vi.stubGlobal("fetch", stubFetch)
  await seedBase(new Date())
  await db.insert(user).values({
    id: "director-1",
    name: "Dir Example",
    email: "dir@example.com",
  })
  requireDirector.mockReset()
  requireDirector.mockResolvedValue({
    id: "director-1",
    name: "Dir Example",
    email: "dir@example.com",
  })
  const today = londonDate(new Date())
  ;({ projectId } = await addProject({
    code: "99-501",
    name: "By hand",
    anchor: today,
    entryStart: new Date(`${addDays(today, -1)}T09:00:00Z`),
  }))
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
})

async function previewed() {
  const preview = await previewInvoice(projectId, until)
  return form({
    projectId,
    until: until.toISOString(),
    fingerprint: preview.fingerprint,
  })
}

describe("createDraftInvoice", () => {
  it("records the director who created it, as a manual run", async () => {
    const result = await createDraftInvoice(null, await previewed())

    expect(result).toMatchObject({ ok: true })
    expect(xeroPosts()).toHaveLength(1)
    const [run] = await db.select().from(invoiceRun)
    expect(run).toMatchObject({ source: "manual", createdBy: "director-1" })
  })

  it("refuses the same preview a second time, and posts nothing more", async () => {
    const data = await previewed()
    await createDraftInvoice(null, data)

    const again = await createDraftInvoice(null, data)

    expect(again).toMatchObject({ ok: false })
    expect(again?.message).toMatch(/changed since it was previewed/)
    expect(xeroPosts()).toHaveLength(1)
  })

  it("is rejected without a session, and posts nothing", async () => {
    requireDirector.mockRejectedValue(new Error("NEXT_REDIRECT"))

    await expect(createDraftInvoice(null, await previewed())).rejects.toThrow(
      "NEXT_REDIRECT"
    )
    expect(xeroPosts()).toHaveLength(0)
    expect(await db.select().from(invoiceRun)).toHaveLength(0)
  })
})
