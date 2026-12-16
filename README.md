# fat-controller

Tandem's internal finance dashboard. It reads the company's Xero organisation, caches it in Postgres, and shows the two directors profit and loss, cash, tax set-asides, take-home and a forecast. It also turns tracked time in Solidtime into draft invoices in Xero.

Next.js 16, React 19, TypeScript, Postgres 17 (Docker locally, Neon in production), Drizzle, Better Auth, Tailwind and shadcn/ui. Deployed on Vercel.

## Set up from a fresh clone

You need Node.js, pnpm and Docker.

1. Install the dependencies.

   ```
   pnpm install
   ```

2. Create `.env.local` from the template, and fill in the blanks.

   ```
   cp .env.example .env.local
   ```

   | Variable                                                                | What to put in it                                                                                                       |
   | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
   | `DATABASE_URL`, `DATABASE_URL_UNPOOLED`                                 | Already point at the Docker Postgres. Leave them. Local work never uses the production database.                        |
   | `BETTER_AUTH_SECRET`                                                    | `openssl rand -base64 32`                                                                                               |
   | `BETTER_AUTH_URL`                                                       | The origin you run on, `http://localhost:3000` locally                                                                  |
   | `DIRECTOR_ACCOUNTS`                                                     | The directors who can sign in, as `Name <email>` separated by commas. There is no sign-up.                              |
   | `DIRECTOR_INITIAL_PASSWORD`                                             | At least 12 characters. It is only set on an account that has no password yet.                                          |
   | `TOKEN_ENCRYPTION_KEY`                                                  | `openssl rand -base64 32`. Encrypts the stored Xero tokens.                                                             |
   | `CRON_SECRET`                                                           | `openssl rand -base64 32`, at least 16 characters. Protects the cron routes.                                            |
   | `XERO_CLIENT_ID`, `XERO_CLIENT_SECRET`                                  | From your app at developer.xero.com (see below). Optional until you connect Xero.                                       |
   | `SOLIDTIME_API_URL`, `SOLIDTIME_API_TOKEN`, `SOLIDTIME_ORGANIZATION_ID` | A Solidtime API token for an owner, admin or manager, and the organisation's id. Optional until you need time tracking. |
   | `ANALYST_DATABASE_URL`                                                  | Only needed on Vercel. Locally the analyst falls back to the role `pnpm db:analyst` creates.                            |

3. Start the database, apply the migrations and seed the directors and default settings.

   ```
   pnpm db:up
   pnpm db:migrate
   pnpm db:seed
   ```

   The seed can be run again at any time. It never overwrites an edited setting or a changed password.

4. Run the app and sign in with a director's email and the initial password.

   ```
   pnpm dev
   ```

`pnpm gates` runs the typecheck, lint, tests and build. It needs the Docker database up, because the database tests use a separate `fat_controller_test` database.

## Connecting Xero

1. At developer.xero.com, create an app and add the redirect URI `<origin>/api/xero/callback` (for example `http://localhost:3000/api/xero/callback`). Add one per origin you use.
2. Put the app's client id and secret in `.env.local` and restart the dev server.
3. Sign in, open Settings, and choose **Connect to Xero**. Sign in to Xero and pick the organisation. Use the Demo Company for anything local. If you authorise several organisations (Xero offers "Continue with N organisations" once one is already authorised), set `XERO_TENANT_ID` to the tenantId of the one to connect, or the app takes the first Xero lists.
4. Choose **Run first sync**. It fetches the organisation's history and can take a few minutes; run it again if it stops part-way. After that the sync runs every day at 05:00 UTC and again in the 17:00 UTC hour, and **Sync now** runs it on demand.

Xero is read-only, except that the app can create draft invoices.

## Invoicing

Each client project is set up in Settings, Projects: its Xero contact, the invoice code, the charge rate per day, the invoice dates (an anchor date and an interval, with extra and skipped dates), the Xero item it bills (optional), whether the invoice has one line or one per person, and the tag put on the time entries it bills. The Xero item must be a sold item whose price equals the charge rate. Left empty, each preview picks the item on the code's latest invoice if it is still sold at the charge rate, otherwise the one sold item priced at the rate.

An invoice bills every finished time entry on the project's Solidtime projects that no earlier invoice has billed, up to the moment it is created. Time is turned into days using the hours per day and day rounding settings, priced at the charge rate, and capped at the project's most days per invoice. The first invoice also needs the forecast start date, which is where billing begins.

Invoices are only ever created as drafts. You review, edit and send them in Xero.

- **On the invoice date.** The sync runs at 05:00 UTC and again in the 17:00 UTC hour. A cron in the 18:00 UTC hour (`/api/cron/invoices`; Vercel picks the minute, so it runs after 6pm London all year, after the evening sync) creates a draft for each active client project whose invoice date is today in London. It bills time up to when Xero and Solidtime last both synced, so time logged afterwards for earlier in the day goes on the next invoice. If the evening sync failed or has not finished, the invoice stops at the morning sync and the rest waits for the next invoice. A project is skipped, with the reason in the response, when Xero is not connected, there is no unbilled time, or Xero and Solidtime have not both synced that day. An entry whose timer is still running is left off the invoice and billed on the next one once stopped. A project already invoiced today is skipped, so calling the route twice does nothing. The route needs `Authorization: Bearer $CRON_SECRET`.
- **By hand.** The Invoices page shows each project's next invoice date and a preview up to now: the lines, totals, the Solidtime total and the difference, the invoice number, the due date, any warnings and anything that blocks it. **Create draft invoice** asks you to confirm, then creates it only if the preview is still what Xero would get. A missed invoice date is not caught up by the cron: create it here.
- **Tags.** Each billed time entry is tagged in Solidtime with the invoice number (or the project's template). If Solidtime fails, the invoice stands and **Retry tags** on the run finishes the job.
- **Past invoices.** Invoices raised before the app, or by hand in Xero, are matched to the time entries they billed so nothing is billed twice. One that cannot be matched is flagged on the Invoices page: settle it with a date window, a lump sum or "no tracked time".

The MCP analyst at `/api/mcp` can read all of this but cannot create an invoice.
