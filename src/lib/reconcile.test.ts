import { describe, expect, it } from "vitest"

import {
  reconcile,
  reconcileDecided,
  roundingBalance,
  type Decision,
  type ReconcileEntry,
  type ReconcileInput,
  type ReconcileInvoice,
  type ReconcileLine,
  type ReconcileResult,
} from "./reconcile"

const day = (d: number, hour: number) =>
  new Date(Date.UTC(2025, 2, d, hour, 0, 0))

const HOUR = 3600

/** One entry per whole day of seven hours, starting on the given March date. */
function days(prefix: string, first: number, count: number): ReconcileEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${first + i}`,
    start: day(first + i, 9),
    seconds: 7 * HOUR,
    userId: "u1",
    billable: true,
  }))
}

const dayLine = (code: string, quantity: string): ReconcileLine => ({
  itemCode: code,
  description: "Development",
  days: quantity,
})

const text = (description: string): ReconcileLine => ({
  itemCode: null,
  description,
  days: null,
})

function sent(
  number: string,
  d: number,
  ...lines: ReconcileLine[]
): ReconcileInvoice {
  return {
    id: `id-${number}`,
    number,
    status: "AUTHORISED",
    date: `2025-03-${String(d).padStart(2, "0")}`,
    sentAt: day(d, 17),
    lines,
  }
}

const input = (over: Partial<ReconcileInput>): ReconcileInput => ({
  project: {
    itemCode: "DEV-DAY",
    hoursPerDay: "7",
    rounding: "0.25",
    split: "single",
  },
  invoices: [],
  entries: [],
  ledgerEntryIds: new Set(),
  catalogue: [],
  ...over,
})

const forNumber = (results: ReconcileResult[], number: string) =>
  results.find((r) => r.number === number)!

describe("reconcile", () => {
  it("matches arrears invoices in the order they were sent, giving each entry to one", () => {
    const entries = days("e", 3, 15)
    const results = reconcile(
      input({
        entries,
        invoices: [
          sent("99-901-I03", 21, dayLine("DEV-DAY", "3")),
          sent("99-901-I01", 7, dayLine("DEV-DAY", "5.25")),
          sent("99-901-I02", 14, dayLine("DEV-DAY", "7")),
        ],
      })
    )

    expect(results.map((r) => [r.number, r.outcome, r.pattern])).toEqual([
      ["99-901-I01", "matched", "arrears"],
      ["99-901-I02", "matched", "arrears"],
      ["99-901-I03", "matched", "arrears"],
    ])
    const assigned = results.flatMap((r) => r.entryIds)
    expect(new Set(assigned).size).toBe(entries.length)
    expect(assigned).toHaveLength(entries.length)
  })

  it("flags a days mismatch with both figures, and the next window starts after it", () => {
    const results = reconcile(
      input({
        entries: days("e", 3, 10),
        invoices: [
          sent("99-901-I01", 7, dayLine("DEV-DAY", "5.30")),
          sent("99-901-I02", 14, dayLine("DEV-DAY", "5")),
        ],
      })
    )

    const [first, second] = results
    expect(first).toMatchObject({
      outcome: "flagged",
      reason: "days differ",
      figure: { invoiced: "5.3000", tracked: "5.0000", difference: "0.3000" },
      entryIds: [],
    })
    expect(second.outcome).toBe("matched")
    expect(second.windowFrom).toEqual(day(7, 17))
    expect(second.entryIds).not.toContain("e-3")
    expect(second.entryIds).not.toContain("e-7")
  })

  it("accepts a difference of one rounding increment", () => {
    const [result] = reconcile(
      input({
        entries: days("e", 3, 5),
        invoices: [sent("99-901-I01", 7, dayLine("DEV-DAY", "5.25"))],
      })
    )
    expect(result.outcome).toBe("matched")
  })

  it("tells lump sum, hosting, voided and mixed invoices apart", () => {
    const entries = [
      ...days("d", 3, 5),
      {
        id: "a-5",
        start: day(5, 12),
        seconds: 7 * HOUR,
        userId: "u2",
        billable: true,
      },
    ]
    const results = reconcile(
      input({
        entries,
        invoices: [
          sent("99-901-I01", 4, text("Milestone deposit")),
          sent("99-901-I02", 9, {
            itemCode: "HOSTING",
            description: "Annual hosting",
            days: null,
          }),
          {
            ...sent("99-901-I03", 10, dayLine("DEV-DAY", "1")),
            status: "VOIDED",
          },
          sent(
            "99-901-I04",
            12,
            dayLine("DEV-DAY", "4"),
            dayLine("DEV-DAY", "0"),
            text("Milestone deposit")
          ),
        ],
      })
    )

    expect(results[0]).toMatchObject({
      outcome: "matched",
      pattern: "lump_sum",
    })
    expect(results[0].entryIds).toHaveLength(2)
    expect(results[1]).toMatchObject({
      outcome: "skipped",
      reason: "hosting invoice",
    })
    expect(results[2].outcome).toBe("skipped")
    expect(results[3]).toMatchObject({ outcome: "matched", pattern: "mixed" })
    expect(results[3].entryIds).toHaveLength(4)
    expect(results[3].windowFrom).toEqual(day(4, 17))
  })

  it.each(["DRAFT", "SUBMITTED", "VOIDED", "DELETED"])(
    "ignores a %s invoice and closes no window",
    (status) => {
      const results = reconcile(
        input({
          entries: days("e", 3, 4),
          invoices: [
            { ...sent("99-901-I01", 5, dayLine("DEV-DAY", "9")), status },
            sent("99-901-I02", 8, dayLine("DEV-DAY", "4")),
          ],
        })
      )
      expect(results[0]).toMatchObject({
        outcome: "skipped",
        reason: `status ${status} bills nothing`,
      })
      expect(results[1].outcome).toBe("matched")
      expect(results[1].windowFrom).toBeNull()
    }
  )

  it("explains an empty window and an item that is not a day-rate item", () => {
    const results = reconcile(
      input({
        entries: days("e", 10, 2),
        invoices: [
          sent("99-901-I01", 5, dayLine("DEV-DAY", "1")),
          sent(
            "99-901-I02",
            12,
            dayLine("DEV-DAY", "2"),
            dayLine("OTHER", "1")
          ),
        ],
      })
    )
    expect(results[0]).toMatchObject({
      outcome: "flagged",
      reason: "no entries in the window",
    })
    expect(results[1]).toMatchObject({
      outcome: "flagged",
      reason: "item is not a day-rate item: OTHER",
    })
  })

  it("falls back to the end of the invoice date in London when nothing records a send", () => {
    const [result] = reconcile(
      input({
        entries: days("e", 3, 2),
        invoices: [
          {
            id: "i1",
            number: "99-901-I01",
            status: "PAID",
            date: "2025-03-04",
            sentAt: null,
            lines: [
              { itemCode: "DEV-DAY", description: null, days: null },
              text("Support retainer"),
            ],
          },
        ],
      })
    )
    expect(result).toMatchObject({
      outcome: "flagged",
      figure: { invoiced: "0.0000", tracked: "2.0000" },
    })
    expect(result.windowTo).toEqual(new Date("2025-03-04T23:59:59.999Z"))
  })

  it("puts the fallback at the end of the London day in summer time", () => {
    const [result] = reconcile(
      input({
        invoices: [
          {
            id: "i1",
            number: "99-901-I01",
            status: "PAID",
            date: "2025-07-01",
            sentAt: null,
            lines: [text("Retainer")],
          },
        ],
      })
    )
    expect(result.windowTo).toEqual(new Date("2025-07-01T22:59:59.999Z"))
  })

  it("claims entries from every Solidtime project mapped to the code", () => {
    const [result] = reconcile(
      input({
        entries: [...days("site", 3, 3), ...days("app", 6, 2)],
        invoices: [sent("99-901-I01", 7, dayLine("DEV-DAY", "5"))],
      })
    )
    expect(result.outcome).toBe("matched")
    expect(result.entryIds).toHaveLength(5)
    expect(result.figure?.tracked).toBe("5.0000")
  })

  it("claims an entry that is not billable like any other", () => {
    const entries = days("e", 3, 3)
    entries[1] = { ...entries[1], billable: false }
    const [result] = reconcile(
      input({
        entries,
        invoices: [sent("99-901-I01", 7, dayLine("DEV-DAY", "3"))],
      })
    )
    expect(result.outcome).toBe("matched")
    expect(result.entryIds).toContain("e-4")
    expect(result.figure?.tracked).toBe("3.0000")
  })

  it("leaves out entries the ledger already holds, running timers and empty entries", () => {
    const running: ReconcileEntry = {
      id: "running",
      start: day(6, 9),
      seconds: null,
      userId: "u1",
      billable: true,
    }
    const empty: ReconcileEntry = { ...running, id: "empty", seconds: 0 }
    const [result] = reconcile(
      input({
        entries: [...days("e", 3, 5), running, empty],
        ledgerEntryIds: new Set(["e-3", "e-4"]),
        invoices: [sent("99-901-I01", 8, dayLine("DEV-DAY", "3"))],
      })
    )
    expect(result.outcome).toBe("matched")
    expect(result.entryIds.sort()).toEqual(["e-5", "e-6", "e-7"])
  })

  it("starts the window after an invoice the app created", () => {
    const results = reconcile(
      input({
        entries: days("e", 3, 6),
        ledgerEntryIds: new Set(["e-3", "e-4", "e-5"]),
        invoices: [
          {
            ...sent("99-901-I01", 20, dayLine("DEV-DAY", "3")),
            recordedCutoff: day(5, 17),
          },
          sent("99-901-I02", 9, dayLine("DEV-DAY", "3")),
        ],
      })
    )
    expect(results.map((r) => [r.number, r.outcome])).toEqual([
      ["99-901-I01", "recorded"],
      ["99-901-I02", "matched"],
    ])
    expect(results[1].entryIds).toEqual(["e-6", "e-7", "e-8"])
  })

  describe("which lines bill days", () => {
    it.each([
      [
        "hosting item",
        { itemCode: "HOSTING", description: "Annual plan", days: null },
        "skipped",
      ],
      ["free text mentioning hosting", text("Website hosting"), "skipped"],
      ["domain registration line", text("Domain Registration"), "skipped"],
      [
        "renewal item",
        { itemCode: "RENEW", description: "Annual renewal", days: null },
        "skipped",
      ],
      [
        "day-rate line mentioning hosting",
        { itemCode: "DEV-DAY", description: "Hosting migration", days: "3" },
        "matched",
      ],
      [
        "day-rate line mentioning a renewal",
        {
          itemCode: "DEV-DAY",
          description: "Contract renewal work",
          days: "3",
        },
        "matched",
      ],
      [
        "day-rate line mentioning a domain",
        { itemCode: "DEV-DAY", description: "Domain migration", days: "3" },
        "matched",
      ],
    ] satisfies [string, ReconcileLine, string][])("%s", (_, line, outcome) => {
      const [result] = reconcile(
        input({
          entries: days("e", 3, 3),
          invoices: [sent("99-901-I01", 7, line)],
        })
      )
      expect(result.outcome).toBe(outcome)
    })

    it("skips hosting and domain free-text lines together", () => {
      const [result] = reconcile(
        input({
          entries: days("e", 3, 3),
          invoices: [
            sent(
              "99-901-I01",
              7,
              text("Monthly Hosting Fee"),
              text("Domain Registration")
            ),
          ],
        })
      )
      expect(result).toMatchObject({
        outcome: "skipped",
        reason: "hosting invoice",
      })
    })

    it("skips an invoice with neither a day-rate item nor free text", () => {
      const [result] = reconcile(
        input({
          entries: days("e", 3, 3),
          catalogue: [{ code: "WIDGET", name: "Widget" }],
          invoices: [
            sent("99-901-I01", 7, {
              itemCode: "WIDGET",
              description: "Widget",
              days: "1",
            }),
          ],
        })
      )
      expect(result).toMatchObject({
        outcome: "skipped",
        reason: "no day-rate item or free-text line",
      })
    })

    const catalogue = [
      { code: "DEV-2024", name: "Developer Day 2024" },
      { code: "ADM-2024", name: "Admin Day 2024" },
      { code: "DOMAIN", name: "Domain renewal" },
    ]
    const priced = (code: string, quantity: string): ReconcileLine => ({
      itemCode: code,
      description: "Day",
      days: quantity,
    })

    it.each([
      [
        "an older-year item matches on days",
        [priced("DEV-2024", "3")],
        "matched",
      ],
      ["the mapped item matches on days", [priced("DEV-DAY", "3")], "matched"],
      [
        "a code mentioning a day outside the catalogue",
        [priced("DEVDAY-2023", "3")],
        "matched",
      ],
      [
        "old and current items are summed",
        [priced("DEV-2024", "1"), priced("DEV-DAY", "2")],
        "matched",
      ],
      [
        "an item gone from the catalogue is judged by its description",
        [{ itemCode: "DV-2022", description: "Developer Day 2022", days: "3" }],
        "matched",
      ],
      [
        "a catalogued item is judged by its name, not the line",
        [
          {
            itemCode: "DOMAIN",
            description: "Renewal for 365 days",
            days: "1",
          },
        ],
        "skipped",
      ],
      [
        "older days outside the tolerance",
        [priced("DEV-2024", "3.5")],
        "flagged",
      ],
      [
        "admin and developer days are compared as one total",
        [priced("DEV-2024", "2"), priced("ADM-2024", "1")],
        "matched",
      ],
      [
        "a total too high is flagged",
        [priced("DEV-2024", "2"), priced("ADM-2024", "2")],
        "flagged",
      ],
      [
        "another sold item alone is skipped",
        [priced("DOMAIN", "1")],
        "skipped",
      ],
    ] satisfies [string, ReconcileLine[], string][])(
      "%s",
      (_, lines, outcome) => {
        const [result] = reconcile(
          input({
            entries: days("d", 3, 3),
            catalogue,
            invoices: [sent("99-901-I01", 6, ...lines)],
          })
        )
        expect(result.outcome).toBe(outcome)
        if (outcome === "matched") expect(result.entryIds).toHaveLength(3)
      }
    )
  })
})

describe("reconcileDecided", () => {
  const decidedInput = () =>
    input({
      entries: days("e", 3, 10),
      invoices: [
        sent("99-901-I01", 7, dayLine("DEV-DAY", "9")),
        sent("99-901-I02", 14, dayLine("DEV-DAY", "5")),
      ],
    })
  const decide = (number: string, decision: Decision) =>
    new Map([[`id-${number}`, decision]])

  it("is reconcile without decisions", () => {
    const got = reconcileDecided(decidedInput(), new Map())
    expect(got).toEqual(reconcile(decidedInput()))
    expect(got[0].outcome).toBe("flagged")
  })

  it("lets a lump sum keep its own window", () => {
    const results = reconcileDecided(
      decidedInput(),
      decide("99-901-I01", { kind: "lump_sum", from: null, to: null })
    )
    expect(results[0]).toMatchObject({
      outcome: "resolved",
      decision: "lump_sum",
    })
    expect(results[0].entryIds).toHaveLength(5)
    expect(results[1]).toMatchObject({ outcome: "matched" })
    expect(results[1].entryIds).toHaveLength(5)
  })

  it("leaves a skipped invoice's time to the next invoice", () => {
    const results = reconcileDecided(
      decidedInput(),
      decide("99-901-I01", { kind: "skip", from: null, to: null })
    )
    expect(results[0]).toMatchObject({ outcome: "resolved", entryIds: [] })
    expect(results[1]).toMatchObject({ outcome: "flagged", entryIds: [] })
    expect(results[1].figure).toMatchObject({
      invoiced: "5.0000",
      tracked: "10.0000",
    })
  })

  it("lets a window claim entries the next invoice then leaves out", () => {
    const results = reconcileDecided(
      decidedInput(),
      decide("99-901-I01", {
        kind: "window",
        from: "2025-03-03",
        to: "2025-03-07",
      })
    )
    expect(results[0]).toMatchObject({
      outcome: "resolved",
      decision: "window",
    })
    expect(results[0].entryIds).toHaveLength(5)
    expect(results[1].outcome).toBe("matched")
    expect(results[1].entryIds).toHaveLength(5)
    expect(results[1].entryIds).not.toContain("e-3")
  })

  it("counts both ends of a window as London days", () => {
    const results = reconcileDecided(
      decidedInput(),
      decide("99-901-I01", {
        kind: "window",
        from: "2025-03-04",
        to: "2025-03-05",
      })
    )
    expect(results[0].entryIds).toEqual(["e-4", "e-5"])
  })

  it("takes a lump sum on an invoice that already matched as it is", () => {
    const results = reconcileDecided(
      input({
        entries: days("e", 3, 5),
        invoices: [sent("99-901-I01", 7, dayLine("DEV-DAY", "5"))],
      }),
      decide("99-901-I01", { kind: "lump_sum", from: null, to: null })
    )
    expect(forNumber(results, "99-901-I01").outcome).toBe("matched")
  })
})

describe("reconcile with prepaid time", () => {
  it("leaves prepaid time off a day-rate invoice but gives it to a fixed-fee one", () => {
    const [paid, prepaid, later, laterPrepaid] = days("e", 3, 4)
    const results = reconcile(
      input({
        entries: [
          paid,
          { ...prepaid, prepaid: true },
          later,
          { ...laterPrepaid, prepaid: true },
        ],
        invoices: [
          sent("99-901-I01", 4, text("Fixed fee, part 1")),
          sent("99-901-I02", 7, dayLine("DEV-DAY", "1")),
        ],
      })
    )

    expect(forNumber(results, "99-901-I01").entryIds).toEqual([
      paid.id,
      prepaid.id,
    ])
    expect(forNumber(results, "99-901-I02")).toMatchObject({
      outcome: "matched",
      entryIds: [later.id],
    })
  })
})

describe("reconcile with invoice-number tags", () => {
  it("bills a tagged entry on its invoice, wherever it was logged", () => {
    const [early, onTime] = days("e", 3, 2)
    const results = reconcile(
      input({
        entries: [{ ...early, tags: ["meeting", "99-901-i02"] }, onTime],
        invoices: [
          sent("99-901-I01", 7, dayLine("DEV-DAY", "1")),
          sent("99-901-I02", 14, dayLine("DEV-DAY", "1")),
        ],
      })
    )

    expect(results.map((r) => [r.number, r.outcome, r.entryIds])).toEqual([
      ["99-901-I01", "matched", [onTime.id]],
      ["99-901-I02", "matched", [early.id]],
    ])
  })

  it("gives an invoice with tagged entries only those, leaving older untagged time unbilled", () => {
    const [billedElsewhere, tagged] = days("e", 3, 2)
    const results = reconcile(
      input({
        entries: [billedElsewhere, { ...tagged, tags: ["99-901-I01"] }],
        invoices: [sent("99-901-I01", 7, dayLine("DEV-DAY", "1"))],
      })
    )

    expect(results[0]).toMatchObject({
      outcome: "matched",
      entryIds: [tagged.id],
    })
  })

  it("keeps tagged entries out of a director's window for another invoice", () => {
    const [tagged, untagged] = days("e", 3, 2)
    const results = reconcileDecided(
      input({
        entries: [{ ...tagged, tags: ["99-901-I02"] }, untagged],
        invoices: [
          sent("99-901-I01", 7, dayLine("DEV-DAY", "5")),
          sent("99-901-I02", 14, dayLine("DEV-DAY", "1")),
        ],
      }),
      new Map([
        [
          "id-99-901-I01",
          { kind: "window", from: "2025-03-01", to: "2025-03-07" },
        ],
      ])
    )

    expect(forNumber(results, "99-901-I01").entryIds).toEqual([untagged.id])
    expect(forNumber(results, "99-901-I01").figure).toEqual({
      invoiced: "5.0000",
      tracked: "1.0000",
      exact: "1.0000",
      difference: "4.0000",
      rounding: null,
    })
    expect(forNumber(results, "99-901-I02").entryIds).toEqual([tagged.id])
  })

  describe("on an invoice a director settled", () => {
    const [inWindow, late, next] = days("e", 3, 3)
    const settledInput = (nextDays: string) =>
      input({
        entries: [inWindow, { ...late, tags: ["99-901-i01"] }, next],
        invoices: [
          sent("99-901-I01", 4, dayLine("DEV-DAY", "5")),
          sent("99-901-I02", 14, dayLine("DEV-DAY", nextDays)),
        ],
      })

    it("keeps an entry tagged with its number on it when a window settles it", () => {
      const results = reconcileDecided(
        settledInput("1"),
        new Map([
          [
            "id-99-901-I01",
            { kind: "window", from: "2025-03-01", to: "2025-03-03" },
          ],
        ])
      )

      expect(forNumber(results, "99-901-I01").entryIds).toEqual([
        inWindow.id,
        late.id,
      ])
      expect(forNumber(results, "99-901-I02").entryIds).toEqual([next.id])
    })

    it("gives an entry tagged with its number to no other invoice when skipped", () => {
      const results = reconcileDecided(
        settledInput("2"),
        new Map([["id-99-901-I01", { kind: "skip", from: null, to: null }]])
      )

      expect(forNumber(results, "99-901-I01").entryIds).toEqual([])
      expect(forNumber(results, "99-901-I02")).toMatchObject({
        outcome: "matched",
        entryIds: [inWindow.id, next.id],
      })
    })
  })

  it("keeps an entry tagged for a number not yet raised out of an untagged invoice's window", () => {
    const [untagged, forNext] = days("e", 3, 2)
    const results = reconcile(
      input({
        entries: [untagged, { ...forNext, tags: ["99-901-i02"] }],
        invoices: [sent("99-901-I01", 7, dayLine("DEV-DAY", "1"))],
        numberPrefix: "99-901-I",
      })
    )

    expect(results[0]).toMatchObject({
      outcome: "matched",
      entryIds: [untagged.id],
    })
  })

  it("reads a tag of the prefix and words as an ordinary tag", () => {
    const [untagged, internal] = days("e", 3, 2)
    const results = reconcile(
      input({
        entries: [untagged, { ...internal, tags: ["99-901-Internal"] }],
        invoices: [sent("99-901-I01", 7, dayLine("DEV-DAY", "2"))],
        numberPrefix: "99-901-I",
      })
    )

    expect(results[0]).toMatchObject({
      outcome: "matched",
      entryIds: [untagged.id, internal.id],
    })
  })
})

describe("rounding balance", () => {
  const entry = (id: string, d: number, hours: number): ReconcileEntry => ({
    id,
    start: day(d, 9),
    seconds: hours * HOUR,
    userId: "u1",
    billable: true,
  })
  const recordedInvoice = (
    days: string,
    billed: [string, number][]
  ): ReconcileInvoice => ({
    ...sent("99-901-I01", 5, dayLine("DEV-DAY", days)),
    recordedCutoff: day(5, 17),
    recordedSeconds: new Map(billed),
  })

  it("figures an app-made invoice from the entries its run billed", () => {
    const [recorded] = reconcile(
      input({
        entries: [entry("a", 3, 8), entry("b", 4, 8)],
        ledgerEntryIds: new Set(["a", "b"]),
        invoices: [
          recordedInvoice("2.25", [
            ["a", 8 * HOUR],
            ["b", 8 * HOUR],
          ]),
        ],
      })
    )
    expect(recorded.outcome).toBe("recorded")
    expect(recorded.figure).toMatchObject({
      invoiced: "2.2500",
      exact: "2.2857",
      rounding: "0.0357",
    })
  })

  it("keeps an app-made invoice's rounding to the seconds it billed", () => {
    // Entry a was edited from 8 to 20 hours after it was invoiced.
    const [recorded] = reconcile(
      input({
        entries: [entry("a", 3, 20), entry("b", 4, 8)],
        ledgerEntryIds: new Set(["a", "b"]),
        invoices: [
          recordedInvoice("2.25", [
            ["a", 8 * HOUR],
            ["b", 8 * HOUR],
          ]),
        ],
      })
    )
    expect(recorded.figure).toMatchObject({ exact: "2.2857" })
    expect(roundingBalance([recorded])).toBe("0.0357")
  })

  it("keeps an app-made invoice's rounding when a billed entry has left the cache", () => {
    // Entry b was deleted in Solidtime after it was invoiced.
    const [recorded] = reconcile(
      input({
        entries: [entry("a", 3, 8)],
        ledgerEntryIds: new Set(["a", "b"]),
        invoices: [
          recordedInvoice("2.25", [
            ["a", 8 * HOUR],
            ["b", 8 * HOUR],
          ]),
        ],
      })
    )
    expect(recorded.figure).toMatchObject({
      exact: "2.2857",
      rounding: "0.0357",
    })
  })

  it("leaves out an app-made invoice a cap cut short", () => {
    // 12 days tracked, capped at 10.
    const [recorded] = reconcile(
      input({
        entries: [entry("a", 3, 84)],
        ledgerEntryIds: new Set(["a"]),
        invoices: [recordedInvoice("10", [["a", 84 * HOUR]])],
      })
    )
    expect(recorded.figure).toMatchObject({ exact: "12.0000", rounding: null })
    expect(roundingBalance([recorded])).toBe("0.0000")
  })

  it("leaves out an invoice decided a lump sum", () => {
    const results = reconcileDecided(
      input({
        entries: days("e", 3, 12),
        invoices: [sent("99-901-I01", 20, dayLine("DEV-DAY", "5"))],
      }),
      new Map([["id-99-901-I01", { kind: "lump_sum", from: null, to: null }]])
    )
    expect(results[0]).toMatchObject({
      outcome: "resolved",
      decision: "lump_sum",
    })
    expect(roundingBalance(results)).toBe("0.0000")
  })

  it("leaves out a window whose days differ by more than rounding", () => {
    const results = reconcileDecided(
      input({
        entries: days("e", 3, 12),
        invoices: [sent("99-901-I01", 20, dayLine("DEV-DAY", "5"))],
      }),
      new Map([
        [
          "id-99-901-I01",
          { kind: "window", from: "2025-03-01", to: "2025-03-20" },
        ],
      ])
    )
    expect(results[0].figure).toMatchObject({ exact: "12.0000" })
    expect(roundingBalance(results)).toBe("0.0000")
  })

  it("adds what each invoice in the ledger left unbilled, and ignores flagged ones", () => {
    const figure = (invoiced: string, rounding: string | null) => ({
      invoiced,
      exact: invoiced,
      tracked: invoiced,
      difference: "0",
      rounding,
    })
    expect(
      roundingBalance([
        { outcome: "matched", figure: figure("2.25", "0.15"), decision: null },
        {
          outcome: "recorded",
          figure: figure("3.00", "-0.10"),
          decision: null,
        },
        { outcome: "resolved", figure: null, decision: "skip" },
        { outcome: "flagged", figure: figure("1.00", "4.00"), decision: null },
      ])
    ).toBe("0.0500")
  })
})
