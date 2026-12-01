import "server-only"

import { eq } from "drizzle-orm"

import { db } from "@/db"
import { contractorBill, person } from "@/db/schema"
import { addDays } from "@/lib/forecast"

export type BillDetails = {
  personId: string
  issuedOn: string
  periodStart: string
  periodEnd: string
  amountGbp: string
}

/** A bill the person already has on that issue date, so it can't be saved there. */
export class BillClash extends Error {
  constructor() {
    super("There's already a bill for this person issued that day.")
  }
}

/** The contractors who can be billed, by name. */
export async function contractors(): Promise<{ id: string; name: string }[]> {
  return db
    .select({ id: person.id, name: person.name })
    .from(person)
    .where(eq(person.kind, "contractor"))
}

async function termsFor(personId: string): Promise<number> {
  const [row] = await db
    .select({ terms: person.billTermsDays })
    .from(person)
    .where(eq(person.id, personId))
  if (!row) throw new Error("Unknown person")
  return row.terms
}

/**
 * The stored bill for a person and bill date. A forecast bill isn't stored yet,
 * so acting on one saves it at its current figures, as if it had been entered.
 */
export async function ensureBill(v: BillDetails): Promise<string> {
  const dueOn = addDays(v.issuedOn, await termsFor(v.personId))
  const [bill] = await db
    .insert(contractorBill)
    .values({ ...v, dueOn })
    .onConflictDoUpdate({
      target: [contractorBill.personId, contractorBill.issuedOn],
      set: {
        periodStart: v.periodStart,
        periodEnd: v.periodEnd,
        amountGbp: v.amountGbp,
        dueOn,
      },
    })
    .returning({ id: contractorBill.id })
  return bill.id
}

/**
 * Enter a bill: update the stored one by its id, or store a forecast bill with
 * the figures given. The forecast drops its own bill for any period an entered
 * bill covers, so a bill issued after the forecast's date still replaces it.
 */
export async function enterBill(
  v: BillDetails & {
    id: string | null
    payOrder?: number | null
    plannedPayOn?: string | null
  }
): Promise<string> {
  const { id, payOrder, plannedPayOn, ...bill } = v
  const plan = {
    ...(payOrder !== undefined && { payOrder }),
    ...(plannedPayOn !== undefined && { plannedPayOn }),
  }
  const dueOn = addDays(bill.issuedOn, await termsFor(bill.personId))
  try {
    if (id) {
      const [row] = await db
        .update(contractorBill)
        .set({ ...bill, dueOn, ...plan })
        .where(eq(contractorBill.id, id))
        .returning({ id: contractorBill.id })
      if (!row) throw new Error("Unknown bill")
      return row.id
    }
    const [row] = await db
      .insert(contractorBill)
      .values({ ...bill, dueOn, ...plan })
      .returning({ id: contractorBill.id })
    return row.id
  } catch (e) {
    if (isUniqueViolation(e)) throw new BillClash()
    throw e
  }
}

function isUniqueViolation(e: unknown): boolean {
  for (let c: unknown = e; c instanceof Error; c = c.cause)
    if ((c as { code?: string }).code === "23505") return true
  return false
}
