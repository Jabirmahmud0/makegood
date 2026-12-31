import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  calculateExposureWindows,
  classifyTimestampInExposureWindow,
  type ExposureWindow,
} from "./exposure-window.js";
import { matchOrderLine, matchOrderLines, type OrderLineInput } from "./match-order-lines.js";
import { createMoney, isEqualMoney } from "./money.js";
import { buildPriceHistory, type PriceChange, type PriceSnapshot } from "./price-history.js";

const MINUTE_MS = 60 * 1_000;
const T_12_00 = Date.UTC(2026, 11, 30, 12, 0, 0);
const T_13_00 = Date.UTC(2026, 11, 30, 13, 0, 0);
const T_13_30 = Date.UTC(2026, 11, 30, 13, 30, 0);
const T_14_00 = Date.UTC(2026, 11, 30, 14, 0, 0);
const T_14_30 = Date.UTC(2026, 11, 30, 14, 30, 0);
const T_15_00 = Date.UTC(2026, 11, 30, 15, 0, 0);
const T_15_30 = Date.UTC(2026, 11, 30, 15, 30, 0);
const T_15_45 = Date.UTC(2026, 11, 30, 15, 45, 0);
const T_16_00 = Date.UTC(2026, 11, 30, 16, 0, 0);
const T_16_30 = Date.UTC(2026, 11, 30, 16, 30, 0);
const T_17_00 = Date.UTC(2026, 11, 30, 17, 0, 0);

const BASE_SNAPSHOT: PriceSnapshot = {
  variantId: "var_1",
  price: createMoney(10_000, "USD"),
  capturedAtMs: T_12_00,
};

function makeLine(overrides: Partial<OrderLineInput> = {}): OrderLineInput {
  return {
    orderId: "ord_1",
    orderLineId: "line_1",
    variantId: "var_1",
    placedAtMs: T_14_30,
    unitPriceCharged: createMoney(11_000, "USD"),
    ...overrides,
  };
}

describe("Match affected order lines", () => {
  it("classifies exact window start, interior, end, and grace-period boundaries accurately", () => {
    const intervals = buildPriceHistory(BASE_SNAPSHOT, [
      { id: "c1", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
      { id: "c2", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_16_00 },
    ]);
    const windows = calculateExposureWindows(intervals, {
      intendedPrice: createMoney(10_000, "USD"),
      gracePeriodMs: 60 * MINUTE_MS,
    });

    // Just before start: outside
    const beforeStart = matchOrderLine(makeLine({ placedAtMs: T_14_00 - 1 }), windows);
    expect(beforeStart.confidence).toBe("not_affected");
    expect(beforeStart.reasonCode).toBe("outside_exposure_windows");
    expect(beforeStart.evidence).toBeNull();
    expect(beforeStart.reason.length).toBeGreaterThan(0);

    // Exact start: confirmed
    const atStart = matchOrderLine(makeLine({ placedAtMs: T_14_00 }), windows);
    expect(atStart.confidence).toBe("confirmed");
    expect(atStart.reasonCode).toBe("confirmed_within_certain_window");
    expect(atStart.evidence?.windowPosition).toBe("certain");
    expect(atStart.evidence?.intendedPrice).toEqual(createMoney(10_000, "USD"));
    expect(atStart.evidence?.wrongPrice).toEqual(createMoney(11_000, "USD"));

    // Last millisecond before fix: confirmed
    const justBeforeEnd = matchOrderLine(makeLine({ placedAtMs: T_16_00 - 1 }), windows);
    expect(justBeforeEnd.confidence).toBe("confirmed");

    // Exact fix instant: grace period -> possible
    const atEnd = matchOrderLine(makeLine({ placedAtMs: T_16_00 }), windows);
    expect(atEnd.confidence).toBe("possible");
    expect(atEnd.reasonCode).toBe("possible_within_grace_period");
    expect(atEnd.evidence?.windowPosition).toBe("grace_period");

    // Last millisecond of grace period: possible
    const beforeGraceEnd = matchOrderLine(makeLine({ placedAtMs: T_17_00 - 1 }), windows);
    expect(beforeGraceEnd.confidence).toBe("possible");
    expect(beforeGraceEnd.reasonCode).toBe("possible_within_grace_period");

    // Exact grace period end: outside
    const atGraceEnd = matchOrderLine(makeLine({ placedAtMs: T_17_00 }), windows);
    expect(atGraceEnd.confidence).toBe("not_affected");
    expect(atGraceEnd.reasonCode).toBe("outside_exposure_windows");
  });

  it("marks lines placed in leading or trailing uncertain change edges as possible", () => {
    const intervals = buildPriceHistory(BASE_SNAPSHOT, [
      {
        id: "wrong",
        variantId: "var_1",
        newPrice: createMoney(11_000, "USD"),
        earliestChangedAtMs: T_13_00,
        latestChangedAtMs: T_14_00,
      },
      {
        id: "fixed",
        variantId: "var_1",
        newPrice: createMoney(10_000, "USD"),
        earliestChangedAtMs: T_15_30,
        latestChangedAtMs: T_16_00,
      },
    ]);
    const windows = calculateExposureWindows(intervals, {
      intendedPrice: createMoney(10_000, "USD"),
      gracePeriodMs: 60 * MINUTE_MS,
    });

    const leading = matchOrderLine(makeLine({ placedAtMs: T_13_30 }), windows);
    expect(leading.confidence).toBe("possible");
    expect(leading.reasonCode).toBe("possible_within_uncertain_edge");
    expect(leading.evidence?.windowPosition).toBe("uncertain");

    const core = matchOrderLine(makeLine({ placedAtMs: T_14_30 }), windows);
    expect(core.confidence).toBe("confirmed");
    expect(core.reasonCode).toBe("confirmed_within_certain_window");

    const trailing = matchOrderLine(makeLine({ placedAtMs: T_15_45 }), windows);
    expect(trailing.confidence).toBe("possible");
    expect(trailing.reasonCode).toBe("possible_within_uncertain_edge");
    expect(trailing.evidence?.windowPosition).toBe("uncertain");
  });

  it("handles overlapping grace periods and a price that was wrong twice with different values", () => {
    // Window 1: $110 [14:00, 15:00), grace [15:00, 16:00)
    // Window 2: $125 [15:30, 16:30), grace [16:30, 17:30)
    const intervals = buildPriceHistory(BASE_SNAPSHOT, [
      { id: "c1", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
      { id: "c2", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_15_00 },
      { id: "c3", variantId: "var_1", newPrice: createMoney(12_500, "USD"), changedAtMs: T_15_30 },
      { id: "c4", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_16_30 },
    ]);
    const windows = calculateExposureWindows(intervals, {
      intendedPrice: createMoney(10_000, "USD"),
      gracePeriodMs: 60 * MINUTE_MS,
    });

    // At 15:45, charged $110 -> matches Window 1's grace period (possible)
    const firstWindowGrace = matchOrderLine(
      makeLine({ placedAtMs: T_15_45, unitPriceCharged: createMoney(11_000, "USD") }),
      windows,
    );
    expect(firstWindowGrace.confidence).toBe("possible");
    expect(firstWindowGrace.reasonCode).toBe("possible_within_grace_period");
    expect(firstWindowGrace.evidence?.window.sourceChangeId).toBe("c1");

    // At 15:45, charged $125 -> matches Window 2's certain range (confirmed)
    const secondWindowCertain = matchOrderLine(
      makeLine({ placedAtMs: T_15_45, unitPriceCharged: createMoney(12_500, "USD") }),
      windows,
    );
    expect(secondWindowCertain.confidence).toBe("confirmed");
    expect(secondWindowCertain.reasonCode).toBe("confirmed_within_certain_window");
    expect(secondWindowCertain.evidence?.window.sourceChangeId).toBe("c3");
  });

  it("prefers confirmed over grace_period when two windows with the same wrong price overlap", () => {
    const intervals = buildPriceHistory(BASE_SNAPSHOT, [
      { id: "c1", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
      { id: "c2", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_15_00 },
      { id: "c3", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_15_30 },
      { id: "c4", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_16_30 },
    ]);
    const windows = calculateExposureWindows(intervals, {
      intendedPrice: createMoney(10_000, "USD"),
      gracePeriodMs: 60 * MINUTE_MS,
    });

    const result = matchOrderLine(
      makeLine({ placedAtMs: T_15_45, unitPriceCharged: createMoney(11_000, "USD") }),
      windows,
    );
    expect(result.confidence).toBe("confirmed");
    expect(result.reasonCode).toBe("confirmed_within_certain_window");
    expect(result.evidence?.window.sourceChangeId).toBe("c3");
  });

  it("matches a multi-item order across affected, unaffected, and legitimate-sale lines", () => {
    const var1Windows = calculateExposureWindows(
      buildPriceHistory(BASE_SNAPSHOT, [
        {
          id: "bad_1",
          variantId: "var_1",
          newPrice: createMoney(11_000, "USD"),
          changedAtMs: T_14_00,
        },
        // Legitimate flash sale during the incident, excluded via includedChangeIds
        {
          id: "legit_sale",
          variantId: "var_1",
          newPrice: createMoney(8_000, "USD"),
          changedAtMs: T_15_00,
        },
      ]),
      {
        intendedPrice: createMoney(10_000, "USD"),
        includedChangeIds: ["bad_1"],
        gracePeriodMs: 30 * MINUTE_MS,
      },
    );

    // Variant 2 (e.g., deleted afterward; history still exists and matches orders)
    const var2Windows = calculateExposureWindows(
      buildPriceHistory(
        { variantId: "var_deleted", price: createMoney(5_000, "USD"), capturedAtMs: T_12_00 },
        [
          {
            id: "bad_2",
            variantId: "var_deleted",
            newPrice: createMoney(5_500, "USD"),
            changedAtMs: T_14_00,
          },
          {
            id: "fix_2",
            variantId: "var_deleted",
            newPrice: createMoney(5_000, "USD"),
            changedAtMs: T_15_00,
          },
        ],
      ),
      { intendedPrice: createMoney(5_000, "USD"), gracePeriodMs: 60 * MINUTE_MS },
    );

    const allWindows: readonly ExposureWindow[] = [...var1Windows, ...var2Windows];
    const orderLines: readonly OrderLineInput[] = [
      {
        orderId: "ord_multi",
        orderLineId: "l1",
        variantId: "var_1",
        placedAtMs: T_14_30,
        unitPriceCharged: createMoney(11_000, "USD"),
      },
      {
        orderId: "ord_multi",
        orderLineId: "l2",
        variantId: "var_deleted",
        placedAtMs: T_15_30,
        unitPriceCharged: createMoney(5_500, "USD"),
      },
      {
        orderId: "ord_multi",
        orderLineId: "l3",
        variantId: "var_1",
        placedAtMs: T_15_30,
        unitPriceCharged: createMoney(8_000, "USD"),
      },
      {
        orderId: "ord_multi",
        orderLineId: "l4",
        variantId: "var_other",
        placedAtMs: T_14_30,
        unitPriceCharged: createMoney(2_500, "USD"),
      },
    ];

    const results = matchOrderLines(orderLines, allWindows);
    expect(results.map((r) => [r.orderLineId, r.confidence, r.reasonCode])).toEqual([
      ["l1", "confirmed", "confirmed_within_certain_window"],
      ["l2", "possible", "possible_within_grace_period"],
      ["l3", "not_affected", "outside_exposure_windows"],
      ["l4", "not_affected", "variant_not_in_incident"],
    ]);
  });

  it("explains price_mismatch and currency_mismatch when placed during an active window", () => {
    const intervals = buildPriceHistory(BASE_SNAPSHOT, [
      { id: "c1", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
      { id: "c2", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_16_00 },
    ]);
    const windows = calculateExposureWindows(intervals, {
      intendedPrice: createMoney(10_000, "USD"),
    });

    const wrongPrice = matchOrderLine(
      makeLine({ placedAtMs: T_14_30, unitPriceCharged: createMoney(10_000, "USD") }),
      windows,
    );
    expect(wrongPrice.confidence).toBe("not_affected");
    expect(wrongPrice.reasonCode).toBe("price_mismatch");
    expect(wrongPrice.reason).toContain("10000 USD");
    expect(wrongPrice.reason).toContain("11000 USD");

    const wrongCurrency = matchOrderLine(
      makeLine({ placedAtMs: T_14_30, unitPriceCharged: createMoney(11_000, "EUR") }),
      windows,
    );
    expect(wrongCurrency.confidence).toBe("not_affected");
    expect(wrongCurrency.reasonCode).toBe("currency_mismatch");
    expect(wrongCurrency.reason).toContain("EUR");
    expect(wrongCurrency.reason).toContain("USD");
  });

  it("rejects invalid order line inputs", () => {
    expect(() => matchOrderLine(makeLine({ orderId: "" }), [])).toThrow(RangeError);
    expect(() => matchOrderLine(makeLine({ orderLineId: "  " }), [])).toThrow(RangeError);
    expect(() => matchOrderLine(makeLine({ variantId: "" }), [])).toThrow(RangeError);
    expect(() => matchOrderLine(makeLine({ placedAtMs: 12.5 }), [])).toThrow(RangeError);
    expect(() =>
      matchOrderLine(makeLine({ unitPriceCharged: createMoney(-100, "USD") }), []),
    ).toThrow(RangeError);
  });

  describe("properties", () => {
    it("guarantees every confirmed order was placed while the wrong price was certainly live and every result explains itself", async () => {
      const changesArb = fc
        .uniqueArray(
          fc.record({
            latestOffsetMs: fc.integer({ min: 1, max: 100_000 }),
            uncertaintyWidthMs: fc.integer({ min: 0, max: 10_000 }),
            amount: fc.constantFrom(9_000, 10_000, 11_000, 12_500),
          }),
          { selector: (e) => e.latestOffsetMs, maxLength: 12 },
        )
        .map((entries): readonly PriceChange[] =>
          entries.map((entry, idx) => {
            const latestMs = T_12_00 + entry.latestOffsetMs;
            if (entry.uncertaintyWidthMs === 0) {
              return {
                id: `c_${String(idx)}`,
                variantId: "var_1",
                newPrice: createMoney(entry.amount, "USD"),
                changedAtMs: latestMs,
              };
            }
            return {
              id: `c_${String(idx)}`,
              variantId: "var_1",
              newPrice: createMoney(entry.amount, "USD"),
              earliestChangedAtMs: latestMs - entry.uncertaintyWidthMs,
              latestChangedAtMs: latestMs,
            };
          }),
        );

      const linesArb = fc.array(
        fc.record({
          offsetMs: fc.integer({ min: -5_000, max: 120_000 }),
          amount: fc.constantFrom(9_000, 10_000, 11_000, 12_500),
          variantId: fc.constantFrom("var_1", "var_other"),
          currency: fc.constantFrom("USD", "EUR"),
        }),
        { maxLength: 25 },
      );

      await fc.assert(
        fc.property(
          changesArb,
          fc.integer({ min: 0, max: 15_000 }),
          linesArb,
          (changes, gracePeriodMs, rawLines) => {
            const intervals = buildPriceHistory(BASE_SNAPSHOT, changes);
            const windows = calculateExposureWindows(intervals, {
              intendedPrice: createMoney(10_000, "USD"),
              gracePeriodMs,
            });

            const lines: readonly OrderLineInput[] = rawLines.map((raw, idx) => ({
              orderId: `ord_${String(idx)}`,
              orderLineId: `line_${String(idx)}`,
              variantId: raw.variantId,
              placedAtMs: T_12_00 + raw.offsetMs,
              unitPriceCharged: createMoney(raw.amount, raw.currency),
            }));

            const batchResults = matchOrderLines(lines, windows);
            expect(batchResults).toEqual(lines.map((line) => matchOrderLine(line, windows)));

            for (let i = 0; i < lines.length; i += 1) {
              const line = lines[i];
              const result = batchResults[i];
              if (line === undefined || result === undefined) {
                throw new Error("Expected matching line and result");
              }

              // Every result explains itself.
              expect(result.reason.trim().length).toBeGreaterThan(0);

              if (result.confidence === "confirmed") {
                expect(result.evidence).not.toBeNull();
                if (result.evidence !== null) {
                  expect(result.evidence.windowPosition).toBe("certain");
                  expect(
                    classifyTimestampInExposureWindow(result.evidence.window, line.placedAtMs),
                  ).toBe("certain");
                  expect(isEqualMoney(line.unitPriceCharged, result.evidence.wrongPrice)).toBe(
                    true,
                  );
                  expect(line.variantId).toBe(result.evidence.window.variantId);
                }
              } else if (result.confidence === "possible") {
                expect(result.evidence).not.toBeNull();
                if (result.evidence !== null) {
                  expect(["uncertain", "grace_period"]).toContain(result.evidence.windowPosition);
                  expect(isEqualMoney(line.unitPriceCharged, result.evidence.wrongPrice)).toBe(
                    true,
                  );
                }
              } else {
                expect(result.evidence).toBeNull();
              }
            }
          },
        ),
      );
    });
  });
});
