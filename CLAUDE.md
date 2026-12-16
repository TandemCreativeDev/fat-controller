@AGENTS.md

# fat-controller

Tandem's internal finance dashboard: reads Tandem's Xero organisation, caches it in Postgres, and shows the two directors P&L, cash, tax set-asides and take-home. The MCP analyst's plan and status are in `PLAN.md` at the root.

## Stack

Next.js 16 (App Router, `src/`, `proxy.ts`, Cache Components off), React 19, TypeScript strict, pnpm. Postgres 17 in Docker locally, Neon in production, both through Drizzle 1.0 rc (pinned) and `pg`. Better Auth (email and password, sign-in only). Zod 4. Tailwind 4 and shadcn/ui (base-nova). Vitest. Deployed on Vercel `lhr1`; every push to `main` is a production deploy.

## Commands

```
pnpm db:up          # Docker Postgres on :54329
pnpm db:generate    # migration from schema changes
pnpm db:migrate     # apply migrations (unpooled URL)
pnpm db:seed        # idempotent: directors from env, default settings
pnpm dev
pnpm gates          # typecheck, lint, test, build → PASS or FAIL: <step> (needs Docker up: db tests use fat_controller_test)
```

## Layers

`src/db/schema` (tables; the invoice ledger is `src/db/schema/invoicing.ts`) → `src/lib/*.ts` pure logic and Zod (unit-tested) → `src/lib/*-store.ts` server-only queries → Server Components and server actions in `src/app/(app)`. Dashboards read SQL views only (M2+).

Schema intent, constraints and design decisions: `docs/DATABASE.md`.

## Hard rules

- The repo is **public**: no secrets, no Tandem financial data, client names or personal data in code, fixtures, seed or commit messages.
- Never point local work or tests at Neon. Never print or commit `.env*` contents (except `.env.example`).
- Every page and server action calls `requireDirector()`; the proxy is only optimistic.
- The app reads everything in Xero and writes one thing: `POST /Invoices` to create an `ACCREC` invoice that is always a draft, from `src/lib/xero/invoices.ts` only. It never sends a `Status`, and never edits or deletes anything in Xero.
- Xero is never called on page load: only the sync route and the invoice create path call it.
- The app writes tags to Solidtime time entries and nothing else there.
- Never edit a migration that has reached `main` (production runs it on deploy); keep those backward-compatible with the deploy still serving. A migration on an unmerged branch is still a draft: fix it in place, in the PR that owns it, rather than adding a migration that undoes it.
- Read env through `src/env.ts`; build auth URLs from `baseUrl`, never `env.BETTER_AUTH_URL`.
- Money is `numeric(14,2)` GBP; never do money arithmetic in floats in components.
- The MCP analyst (`/api/mcp`) reads, and writes only small, fiddly entries a director would otherwise copy across by hand (such as a bill's total from an email). Each write tool is listed in `WRITE_TOOLS` in `src/lib/mcp/coverage.ts` and reuses the same `src/lib/*-store.ts` function as the page's server action. Free SQL (`run_query`) stays on the read-only `fc_analyst` role.
- The MCP analyst moves with the app: a new page, forecast field, Forecast page field, setting, or field nested inside a tool's result (an invoice, month, set-aside year or row, and so on) must be mapped in `src/lib/mcp/coverage.ts` (to a tool, or hidden with a reason), and a new table must be decided in `src/lib/mcp/access.ts` and explained in `src/lib/mcp/glossary.ts`. The typecheck and `tests/mcp-parity.test.ts` enforce it.
