import { z } from "zod"

// Blank values in a copied .env.example count as unset.
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === "" ? undefined : v), schema.optional())

// Server-side environment, validated once at import. Never read process.env elsewhere.
const schema = z.object({
  DATABASE_URL: z.url(),
  // The MCP analyst's read-only role (fc_analyst). Required on Vercel; locally
  // it falls back to the throwaway local role on DATABASE_URL's server.
  ANALYST_DATABASE_URL: optional(z.url()),
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: optional(z.url()),
  // Xero integration (M1). Optional so the app runs before Xero is set up;
  // code that needs them goes through xeroConfig() in src/lib/xero/config.ts.
  XERO_CLIENT_ID: optional(z.string().min(1)),
  XERO_CLIENT_SECRET: optional(z.string().min(1)),
  TOKEN_ENCRYPTION_KEY: optional(z.string().min(1)),
  XERO_TENANT_ID: optional(z.string().min(1)),
  CRON_SECRET: optional(z.string().min(16)),
  // Solidtime (forecast). Optional so the app runs before it is set up.
  SOLIDTIME_API_URL: optional(z.url()),
  SOLIDTIME_API_TOKEN: optional(z.string().min(1)),
  SOLIDTIME_ORGANIZATION_ID: optional(z.string().min(1)),
  // Vercel system variables (absent locally).
  VERCEL: z.string().optional(),
  VERCEL_ENV: z.enum(["production", "preview", "development"]).optional(),
  VERCEL_URL: z.string().optional(),
  VERCEL_BRANCH_URL: z.string().optional(),
  VERCEL_PROJECT_PRODUCTION_URL: z.string().optional(),
})

const parsed = schema.safeParse(process.env)
if (!parsed.success) {
  // Names only: never echo values.
  const names = parsed.error.issues.map((i) => i.path.join(".")).join(", ")
  throw new Error(`Invalid environment variables: ${names}`)
}

export const env = parsed.data

/**
 * The origin the server builds auth URLs from. On previews BETTER_AUTH_URL is
 * unset, so derive it from the deployment URL. Use this, never env.BETTER_AUTH_URL.
 */
export const baseUrl: string = (() => {
  if (env.VERCEL_ENV === "preview" && env.VERCEL_URL)
    return `https://${env.VERCEL_URL}`
  if (env.BETTER_AUTH_URL) return env.BETTER_AUTH_URL
  if (env.VERCEL_PROJECT_PRODUCTION_URL)
    return `https://${env.VERCEL_PROJECT_PRODUCTION_URL}`
  return "http://localhost:3000"
})()

export const trustedOrigins: string[] = [
  baseUrl,
  ...(env.VERCEL_URL ? [`https://${env.VERCEL_URL}`] : []),
  ...(env.VERCEL_BRANCH_URL ? [`https://${env.VERCEL_BRANCH_URL}`] : []),
  ...(env.VERCEL_PROJECT_PRODUCTION_URL
    ? [`https://${env.VERCEL_PROJECT_PRODUCTION_URL}`]
    : []),
]
