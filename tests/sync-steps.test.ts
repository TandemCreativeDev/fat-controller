import { sql } from "drizzle-orm"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

import { db, pool } from "@/db"
import { runForecastSteps } from "@/lib/forecast-sync"

const stepOf = async (name: string) =>
  (await runForecastSteps("manual", { xeroUpToDate: true })).find(
    (s) => s.resource === name
  )

beforeEach(async () => {
  await db.execute(
    sql`truncate sync_lock, sync_run, invoice_run, project, settings restart identity cascade`
  )
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("offline", { status: 503 }))
  )
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
})

describe("the invoice steps of a sync", () => {
  it("report nothing skipped when they ran and found nothing to do", async () => {
    for (const name of ["invoice_release", "invoice_reconcile"])
      expect(await stepOf(name)).toMatchObject({
        rows: 0,
        complete: true,
        skipped: undefined,
      })
  })

  it("say the lease was busy when another create or reconcile held it", async () => {
    await db.execute(
      sql`insert into sync_lock (id, token, locked_until) values ('invoice', gen_random_uuid(), now() + interval '1 minute')`
    )

    for (const name of ["invoice_release", "invoice_reconcile"])
      expect(await stepOf(name)).toMatchObject({
        rows: 0,
        complete: true,
        skipped: "lease busy",
      })
  })
})
