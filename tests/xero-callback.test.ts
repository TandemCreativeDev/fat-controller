import { NextRequest } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { env } from "@/env"
import { GET } from "@/app/api/xero/callback/route"
import { saveConnection } from "@/lib/xero/tokens"

const STATE = "state-123"

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "xero_oauth_state" ? { value: STATE } : undefined,
    delete: () => {},
  }),
}))

vi.mock("@/lib/session", () => ({
  getDirector: async () => ({ id: "director-1", name: "A", email: "a@x" }),
}))

vi.mock("@/lib/xero/tokens", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/xero/tokens")>()),
  saveConnection: vi.fn(async () => {}),
}))

const TENANTS = [
  {
    tenantId: "11111111-0000-4000-8000-000000000001",
    tenantName: "Demo Company (UK)",
    tenantType: "ORGANISATION",
  },
  {
    tenantId: "22222222-0000-4000-8000-000000000002",
    tenantName: "Second Org",
    tenantType: "ORGANISATION",
  },
]

function stubXero() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes("/connect/token"))
        return Response.json({
          access_token: "access",
          refresh_token: "refresh",
          expires_in: 1800,
        })
      if (url.includes("/connections")) return Response.json(TENANTS)
      throw new Error(`unexpected fetch ${url}`)
    })
  )
}

async function callback() {
  const res = await GET(
    new NextRequest(
      `http://localhost:3000/api/xero/callback?code=abc&state=${STATE}`
    )
  )
  return new URL(res.headers.get("location") ?? "").searchParams
}

describe("xero callback tenant choice", () => {
  beforeEach(() => {
    stubXero()
    vi.mocked(saveConnection).mockClear()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    env.XERO_TENANT_ID = undefined
  })

  it("connects the organisation XERO_TENANT_ID names among several", async () => {
    env.XERO_TENANT_ID = TENANTS[1].tenantId
    const q = await callback()
    expect(q.get("xero")).toBe("connected")
    expect(saveConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANTS[1].tenantId,
        tenantName: "Second Org",
      })
    )
  })

  it("refuses when XERO_TENANT_ID matches no authorised organisation", async () => {
    env.XERO_TENANT_ID = "33333333-0000-4000-8000-000000000003"
    const q = await callback()
    expect(q.get("xero")).toBe("error")
    expect(q.get("reason")).toBe(
      "tenant: XERO_TENANT_ID matches none of the authorised organisations (Demo Company (UK), Second Org)"
    )
    expect(saveConnection).not.toHaveBeenCalled()
  })

  it("connects the first organisation when XERO_TENANT_ID is unset", async () => {
    const q = await callback()
    expect(q.get("xero")).toBe("connected")
    expect(saveConnection).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANTS[0].tenantId })
    )
  })
})
