# fat-controller

Tandem's internal finance dashboard on Xero data. See `docs/SPEC.md` and `docs/PLAN.md`.

```
cp .env.example .env.local   # fill BETTER_AUTH_SECRET and DIRECTOR_INITIAL_PASSWORD
pnpm install
pnpm db:up && pnpm db:migrate && pnpm db:seed
pnpm dev
```

## Connecting Xero

Connect from Settings; if you authorise several organisations (Xero offers "Continue with N organisations" once one is already authorised), set `XERO_TENANT_ID` to the tenantId of the one to connect, or the app takes the first Xero lists.
