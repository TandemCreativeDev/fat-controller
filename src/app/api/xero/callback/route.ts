import { timingSafeEqual } from "node:crypto"

import { cookies } from "next/headers"
import { NextResponse, type NextRequest } from "next/server"

import { env } from "@/env"
import { getDirector } from "@/lib/session"
import { exchangeCode, listTenants, saveConnection } from "@/lib/xero/tokens"

const settings = (request: NextRequest, params: Record<string, string>) =>
  NextResponse.redirect(
    new URL(`/settings?${new URLSearchParams(params)}`, request.url)
  )

export async function GET(request: NextRequest) {
  const director = await getDirector()
  if (!director) return NextResponse.redirect(new URL("/sign-in", request.url))

  const jar = await cookies()
  const expected = jar.get("xero_oauth_state")?.value
  const attempt = jar.get("xero_oauth_scopes")?.value
  jar.delete({ name: "xero_oauth_state", path: "/api/xero" })
  jar.delete({ name: "xero_oauth_scopes", path: "/api/xero" })

  const q = request.nextUrl.searchParams
  const state = q.get("state") ?? ""
  if (
    !expected ||
    state.length !== expected.length ||
    !timingSafeEqual(Buffer.from(state), Buffer.from(expected))
  ) {
    return settings(request, { xero: "error", reason: "state" })
  }

  const error = q.get("error")
  if (error) {
    // Report scopes may be unavailable to this app tier: retry once without them.
    if (error === "invalid_scope" && attempt === "all") {
      return NextResponse.redirect(
        new URL("/api/xero/connect?scopes=core", request.url)
      )
    }
    return settings(request, { xero: "error", reason: error.slice(0, 64) })
  }

  const code = q.get("code")
  if (!code) return settings(request, { xero: "error", reason: "no-code" })

  // Each step reports its own reason so a failure is diagnosable from the settings page.
  let step = "token"
  try {
    const tokens = await exchangeCode(code)
    step = "tenants"
    const tenants = await listTenants(tokens.access_token)
    if (tenants.length === 0)
      return settings(request, { xero: "error", reason: "no-organisation" })
    // One organisation per app (spec). If several were authorised, XERO_TENANT_ID picks one, else the first is used.
    const tenant = env.XERO_TENANT_ID
      ? tenants.find((t) => t.tenantId === env.XERO_TENANT_ID)
      : tenants[0]
    if (!tenant) {
      const names = tenants.map((t) => t.tenantName ?? "unnamed").join(", ")
      return settings(request, {
        xero: "error",
        reason: `tenant: XERO_TENANT_ID matches none of the authorised organisations (${names})`,
      })
    }
    step = "save"
    await saveConnection({
      tenantId: tenant.tenantId,
      tenantName: tenant.tenantName ?? "Xero organisation",
      tokens,
      userId: director.id,
    })
    return settings(request, { xero: "connected" })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`xero callback failed at ${step}:`, message)
    // Token errors carry Xero's OAuth error code (e.g. invalid_client), never a secret.
    const detail = message.match(/failed: (\d+(?: [a-z_]+)?)/)?.[1] ?? ""
    return settings(request, {
      xero: "error",
      reason: `${step}${detail ? ` ${detail}` : ""}`.slice(0, 80),
    })
  }
}
