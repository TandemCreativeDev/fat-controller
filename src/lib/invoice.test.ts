import { describe, expect, it } from "vitest"

import {
  chooseItem,
  difference,
  dueDate,
  groupSeconds,
  nextInvoiceNumber,
  numberTaken,
  priceLines,
  quantiseDays,
  renderTagName,
  solidtimeTotal,
  suggestDirection,
  TagTemplateError,
} from "./invoice"

const hours = (h: number, m = 0) => h * 3600 + m * 60

describe("quantiseDays", () => {
  const defaults = { hoursPerDay: 7.5, rounding: 0.25 }
  const eight = { hoursPerDay: 8, rounding: 0.5 }

  it.each([
    [
      "38.6 hours at 7.5 h/day and 0.25 increment bills 5.25 days",
      138960,
      defaults,
      "5.2500",
    ],
    ["zero duration", 0, defaults, "0.0000"],
    ["single second", 1, defaults, "0.0000"],
    ["one second below half an increment", 3374, defaults, "0.0000"],
    ["at half an increment", 3375, defaults, "0.2500"],
    ["one second above half an increment", 3376, defaults, "0.2500"],
    ["one second below the next half increment", 10124, defaults, "0.2500"],
    ["at the next half increment", 10125, defaults, "0.5000"],
    ["exactly one day", 27000, defaults, "1.0000"],
    ["8 h/day one second below half of a 0.5 increment", 7199, eight, "0.0000"],
    ["8 h/day at half of a 0.5 increment", 7200, eight, "0.5000"],
    ["8 h/day one second above half of a 0.5 increment", 7201, eight, "0.5000"],
    ["8 h/day three quarters of a day", 21600, eight, "1.0000"],
  ])("%s", (_name, seconds, p, expected) => {
    expect(quantiseDays(seconds, p.hoursPerDay, p.rounding)).toBe(expected)
  })

  it("refuses a non-positive day length or increment", () => {
    expect(() => quantiseDays(3600, 0, 0.25)).toThrow()
    expect(() => quantiseDays(3600, 7.5, 0)).toThrow()
    expect(() =>
      priceLines([], {
        hoursPerDay: 0,
        rounding: 0.25,
        chargeRateGbp: "400.00",
        maxDays: null,
      })
    ).toThrow()
  })
})

describe("priceLines", () => {
  const pricing = {
    hoursPerDay: 7.5,
    rounding: 0.25,
    chargeRateGbp: "400.00",
    maxDays: null,
  }

  it("prices 38.6 hours at 5.25 days and 2100.00", () => {
    const priced = priceLines([{ key: "all", seconds: 138960 }], pricing)
    expect(priced.lines).toEqual([
      {
        key: "all",
        seconds: 138960,
        days: "5.2500",
        unitPriceGbp: "400.00",
        totalGbp: "2100.00",
      },
    ])
    expect(priced.totalDays).toBe("5.2500")
    expect(priced.totalGbp).toBe("2100.00")
  })

  it("rounds each member's line on its own", () => {
    const entries = [
      { userId: "alice", seconds: hours(3, 6) },
      { userId: "bob", seconds: hours(3, 6) },
    ]
    const priced = priceLines(groupSeconds(entries, "member"), pricing)
    expect(priced.lines.map((l) => [l.key, l.days])).toEqual([
      ["alice", "0.5000"],
      ["bob", "0.5000"],
    ])
    expect(priced.totalDays).toBe("1.0000")
    expect(priced.totalGbp).toBe("400.00")
  })

  it("rounds a line's money to the penny", () => {
    const priced = priceLines([{ key: "all", seconds: 27000 }], {
      ...pricing,
      chargeRateGbp: "333.335",
    })
    expect(priced.totalGbp).toBe("333.34")
  })

  it("has no lines and no total for no time", () => {
    expect(priceLines([], pricing)).toEqual({
      lines: [],
      totalDays: "0.0000",
      totalGbp: "0.00",
      roundedDays: "0.0000",
    })
  })

  describe("a cap on days", () => {
    it("shrinks a single line to the cap", () => {
      const priced = priceLines([{ key: "all", seconds: 138960 }], {
        ...pricing,
        maxDays: "4",
      })
      expect(priced.totalDays).toBe("4.0000")
      expect(priced.totalGbp).toBe("1600.00")
      expect(priced.roundedDays).toBe("5.2500")
    })

    it("leaves an invoice under the cap alone", () => {
      const priced = priceLines([{ key: "all", seconds: 138960 }], {
        ...pricing,
        maxDays: "10",
      })
      expect(priced.totalDays).toBe("5.2500")
    })

    it("rounds the cap down to whole steps, never billing past it", () => {
      const priced = priceLines([{ key: "all", seconds: 138960 }], {
        ...pricing,
        maxDays: "1.4",
      })
      expect(priced.totalDays).toBe("1.2500")
    })

    it("shares the cap between member lines, never going over it", () => {
      const priced = priceLines(
        [
          { key: "a", seconds: hours(30) },
          { key: "b", seconds: hours(7, 30) },
        ],
        { ...pricing, maxDays: "3" }
      )
      expect(priced.lines.map((l) => l.days)).toEqual(["2.5000", "0.5000"])
      expect(priced.totalDays).toBe("3.0000")
    })
  })
})

describe("solidtimeTotal and difference", () => {
  it("rounds once on the summed duration (the 399.975 divergence)", () => {
    expect(solidtimeTotal(hours(7, 30), "53.33")).toBe("399.98")
    expect(difference("400.00", "399.98")).toBe("0.02")
  })

  it("rounds once on the sum, not per entry", () => {
    expect(solidtimeTotal(1800 + 1800, "0.01")).toBe("0.01")
    expect(difference("100.00", "0.01")).toBe("99.99")
  })

  it("a zero rate is zero, not missing", () => {
    expect(solidtimeTotal(3600, "0")).toBe("0.00")
    expect(difference("100.00", "0.00")).toBe("100.00")
  })
})

describe("groupSeconds", () => {
  const entries = [
    { userId: "bob", seconds: 100 },
    { userId: "alice", seconds: 200 },
    { userId: "bob", seconds: 300 },
  ]

  it("sums everything into one group", () => {
    expect(groupSeconds(entries, "single")).toEqual([
      { key: "all", seconds: 600 },
    ])
  })

  it("sums per person, ordered by key", () => {
    expect(groupSeconds(entries, "member")).toEqual([
      { key: "alice", seconds: 200 },
      { key: "bob", seconds: 400 },
    ])
  })

  it("has no groups for no entries", () => {
    expect(groupSeconds([], "single")).toEqual([])
  })
})

describe("nextInvoiceNumber", () => {
  const live = (...numbers: string[]) =>
    numbers.map((number) => ({ number, status: "AUTHORISED" }))

  it.each([
    ["no previous invoice", [], "99-901-I01"],
    [
      "after the highest, not the count",
      live("99-901-I01", "99-901-I07"),
      "99-901-I08",
    ],
    [
      "a deleted invoice is ignored",
      [
        ...live("99-901-I01", "99-901-I07"),
        { number: "99-901-I08", status: "DELETED" },
      ],
      "99-901-I08",
    ],
    [
      "a voided invoice keeps its number taken",
      [...live("99-901-I01"), { number: "99-901-I02", status: "VOIDED" }],
      "99-901-I03",
    ],
    ["I99 rolls over to I100", live("99-901-I98", "99-901-I99"), "99-901-I100"],
    ["order does not matter", live("99-901-I10", "99-901-I02"), "99-901-I11"],
    [
      "another project's numbers are ignored",
      live("99-902-I05", "99-901-I01"),
      "99-901-I02",
    ],
    [
      "a non-numeric suffix is ignored",
      live("99-901-I04", "99-901-Ixx", "99-901-I05-copy"),
      "99-901-I05",
    ],
    [
      "a signed suffix is ignored",
      live("99-901-I02", "99-901-I+50", "99-901-I-3"),
      "99-901-I03",
    ],
    [
      "a number in another case counts",
      live("99-901-I02", "99-901-i09"),
      "99-901-I10",
    ],
    [
      "a draft counts",
      [{ number: "99-901-I03", status: "DRAFT" }],
      "99-901-I04",
    ],
    [
      "a missing number is ignored",
      [{ number: null, status: "DRAFT" }],
      "99-901-I01",
    ],
  ])("%s", (_name, existing, expected) => {
    expect(nextInvoiceNumber("99-901", existing)).toBe(expected)
  })
})

describe("numberTaken", () => {
  const existing = [
    { number: "99-901-I03", status: "DRAFT", reference: "someone-else" },
    { number: "99-901-I04", status: "DELETED", reference: "gone" },
    { number: "99-901-I05", status: "DRAFT", reference: "mine" },
  ]

  it("is taken by a live invoice with another reference, in any case", () => {
    expect(numberTaken(existing, "99-901-I03", "mine")).toBe(true)
    expect(numberTaken(existing, "99-901-i03", "mine")).toBe(true)
  })

  it("is free when the invoice is deleted or is this run's own", () => {
    expect(numberTaken(existing, "99-901-I04", "mine")).toBe(false)
    expect(numberTaken(existing, "99-901-I05", "mine")).toBe(false)
    expect(numberTaken(existing, "99-901-I06", "mine")).toBe(false)
  })
})

describe("dueDate", () => {
  it("adds the payment terms to the invoice date", () => {
    expect(dueDate("2026-11-27", 30)).toBe("2026-12-27")
    expect(dueDate("2026-12-20", 14)).toBe("2027-01-03")
    expect(dueDate("2026-11-27", 0)).toBe("2026-11-27")
  })
})

describe("renderTagName", () => {
  const parts = { start: "2026-08-10", end: "2026-08-21", number: "99-901-I03" }

  it.each([
    ["chirp:{start:02/01}-{end:02/01}", "chirp:10/08-21/08"],
    ["chirp:{start}-{end}", "chirp:10/08-21/08"],
    ["fortnight-{end:2006-01-02}", "fortnight-2026-08-21"],
    ["{end:Mon 2 Jan 06}", "Fri 21 Aug 26"],
    ["flat", "flat"],
    ["{number}", "99-901-I03"],
    ["{number}:{start:02/01}-{end:02/01}", "99-901-I03:10/08-21/08"],
    ["", ""],
  ])("%s", (template, expected) => {
    expect(renderTagName(template, parts)).toBe(expected)
  })

  it.each(["chirp:{begin}", "{nope}", "{number:x}", "{start"])(
    "refuses %s",
    (template) => {
      expect(() => renderTagName(template, parts)).toThrow(TagTemplateError)
    }
  )

  it("refuses {number} when there is no number yet", () => {
    expect(() => renderTagName("{number}", { ...parts, number: "" })).toThrow(
      TagTemplateError
    )
  })
})

describe("chooseItem", () => {
  const items = [
    { code: "DD-OLD", isSold: true, salesUnitPrice: "300.0000" },
    { code: "DD-NEW", isSold: true, salesUnitPrice: "400.0000" },
    { code: "DD-ALT", isSold: true, salesUnitPrice: "350.0000" },
    { code: "UNSOLD", isSold: false, salesUnitPrice: "350.0000" },
  ]
  const choose = (o: Partial<Parameters<typeof chooseItem>[0]>) =>
    chooseItem({
      projectItem: null,
      rateGbp: "400.00",
      lastInvoiceItems: [],
      items,
      ...o,
    })

  it("takes the project's own item first", () => {
    expect(
      choose({ projectItem: "dd-new", lastInvoiceItems: ["DD-OLD"] })
    ).toEqual({ code: "DD-NEW", source: "project" })
  })

  it.each([
    ["missing", "NOPE", "item_not_in_xero"],
    ["not sold", "UNSOLD", "item_not_sold"],
    ["at another price", "DD-OLD", "item_price_differs"],
  ])("blocks on a project item %s", (_n, projectItem, problem) => {
    expect(choose({ projectItem })).toMatchObject({ problem })
  })

  it("takes the latest invoice's item when it is sold at the rate", () => {
    const withTwin = [
      ...items,
      { code: "DD-TWIN", isSold: true, salesUnitPrice: "400.0000" },
    ]
    expect(choose({ items: withTwin, lastInvoiceItems: ["DD-TWIN"] })).toEqual({
      code: "DD-TWIN",
      source: "last_invoice",
    })
  })

  it("moves to the item at the new rate after a rate rise", () => {
    expect(choose({ lastInvoiceItems: ["DD-OLD"] })).toEqual({
      code: "DD-NEW",
      source: "rate",
    })
  })

  it("matches a new project's rate to the one sold item at that price", () => {
    expect(choose({ rateGbp: "350.00" })).toEqual({
      code: "DD-ALT",
      source: "rate",
    })
  })

  it("blocks when no sold item is at the rate", () => {
    expect(choose({ rateGbp: "999.00" })).toMatchObject({
      problem: "missing_item",
    })
  })

  it("blocks when several sold items are at the rate", () => {
    const withTwin = [
      ...items,
      { code: "DD-TWIN", isSold: true, salesUnitPrice: "400.0000" },
    ]
    expect(choose({ items: withTwin })).toMatchObject({
      problem: "item_ambiguous",
    })
  })

  it("blocks when the latest invoice bills several items", () => {
    expect(choose({ lastInvoiceItems: ["DD-NEW", "DD-ALT"] })).toMatchObject({
      problem: "several_items",
    })
  })

  it("chooses nothing without a rate or a project item", () => {
    expect(choose({ rateGbp: null })).toBeNull()
  })
})

describe("rounding direction", () => {
  const pricing = {
    hoursPerDay: 7.5,
    rounding: 0.25,
    chargeRateGbp: "400.00",
    maxDays: null,
  }
  // 5.2 days: nearest and down give 5.25 and 5, up gives 5.25.
  const seconds = 5.2 * 7.5 * 3600

  it.each([
    ["nearest", "5.2500"],
    ["up", "5.2500"],
    ["down", "5.0000"],
  ] as const)("rounds %s", (direction, days) => {
    expect(
      priceLines([{ key: "all", seconds }], { ...pricing, direction }).totalDays
    ).toBe(days)
  })

  it("leaves a whole step where it is", () => {
    for (const direction of ["up", "down"] as const)
      expect(
        priceLines([{ key: "all", seconds: 27000 }], { ...pricing, direction })
          .totalDays
      ).toBe("1.0000")
  })
})

describe("suggestDirection", () => {
  it("picks the way that leaves the balance nearest zero", () => {
    expect(
      suggestDirection({ nearest: "0.3000", up: "0.0500", down: "0.5500" })
    ).toBe("up")
    expect(
      suggestDirection({ nearest: "-0.2000", up: "-0.2000", down: "0.0500" })
    ).toBe("down")
  })

  it("keeps nearest on a tie", () => {
    expect(
      suggestDirection({ nearest: "0.1000", up: "-0.1000", down: "0.1000" })
    ).toBe("nearest")
  })
})
