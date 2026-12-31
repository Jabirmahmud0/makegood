import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  calculateExposureWindows,
  classifyTimestampInExposureWindow,
  DEFAULT_GRACE_PERIOD_MS,
  isExposureWindowMonitoringComplete,
} from "./exposure-window.js";
import { createMoney, CurrencyMismatchError, isEqualMoney } from "./money.js";
import { buildPriceHistory, type PriceChange, type PriceSnapshot } from "./price-history.js";

const MINUTE_MS = 60 * 1_000;
const T_12_00 = Date.UTC(2026, 11, 30, 12, 0, 0);
const T_13_00 = Date.UTC(2026, 11, 30, 13, 0, 0);
const T_14_00 = Date.UTC(2026, 11, 30, 14, 0, 0);
const T_15_00 = Date.UTC(2026, 11, 30, 15, 0, 0);
const T_15_30 = Date.UTC(2026, 11, 30, 15, 30, 0);
const T_16_00 = Date.UTC(2026, 11, 30, 16, 0, 0);
const T_17_00 = Date.UTC(2026, 11, 30, 17, 0, 0);
const T_18_00 = Date.UTC(2026, 11, 30, 18, 0, 0);

const BASE_SNAPSHOT: PriceSnapshot = {
  variantId: "var_1",
  price: createMoney(10_000, "USD"),
  capturedAtMs: T_12_00,
};

describe("Exposure windows", () => {
  it("returns no windows when the price always matched the intended price", () => {
    const intervals = buildPriceHistory(BASE_SNAPSHOT, []);
    const windows = calculateExposureWindows(intervals, {
      intendedPrice: createMoney(10_000, "USD"),
    });

    expect(windows).toEqual([]);
  });

  it("calculates a single exposure window with the default 60-minute grace period", () => {
    const intervals = buildPriceHistory(BASE_SNAPSHOT, [
      { id: "c1", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
      { id: "c2", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_16_00 },
    ]);

    const windows = calculateExposureWindows(intervals, {
      intendedPrice: createMoney(10_000, "USD"),
    });

    expect(windows).toEqual([
      {
        variantId: "var_1",
        wrongPrice: createMoney(11_000, "USD"),
        intendedPrice: createMoney(10_000, "USD"),
        sourceChangeId: "c1",
        validFrom: { earliestMs: T_14_00, latestMs: T_14_00 },
        validTo: { earliestMs: T_16_00, latestMs: T_16_00 },
        certainRange: { startMs: T_14_00, endMs: T_16_00 },
        uncertainRanges: [],
        gracePeriodRange: { startMs: T_16_00, endMs: T_16_00 + DEFAULT_GRACE_PERIOD_MS },
        isOpen: false,
        monitoringEndsAtMs: T_17_00,
      },
    ]);

    const win = windows[0];
    if (win === undefined) {
      throw new Error("Expected one window");
    }

    expect(classifyTimestampInExposureWindow(win, T_14_00 - 1)).toBe("outside");
    expect(classifyTimestampInExposureWindow(win, T_14_00)).toBe("certain");
    expect(classifyTimestampInExposureWindow(win, T_16_00 - 1)).toBe("certain");
    expect(classifyTimestampInExposureWindow(win, T_16_00)).toBe("grace_period");
    expect(classifyTimestampInExposureWindow(win, T_17_00 - 1)).toBe("grace_period");
    expect(classifyTimestampInExposureWindow(win, T_17_00)).toBe("outside");

    expect(isExposureWindowMonitoringComplete(win, T_17_00 - 1)).toBe(false);
    expect(isExposureWindowMonitoringComplete(win, T_17_00)).toBe(true);
  });

  it("produces two exposure windows when a price was wrong twice (with different values)", () => {
    const intervals = buildPriceHistory(BASE_SNAPSHOT, [
      { id: "c1", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
      { id: "c2", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_15_00 },
      { id: "c3", variantId: "var_1", newPrice: createMoney(12_500, "USD"), changedAtMs: T_16_00 },
      { id: "c4", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_17_00 },
    ]);

    const windows = calculateExposureWindows(intervals, {
      intendedPrice: createMoney(10_000, "USD"),
      gracePeriodMs: 30 * MINUTE_MS,
    });

    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({
      wrongPrice: createMoney(11_000, "USD"),
      sourceChangeId: "c1",
      certainRange: { startMs: T_14_00, endMs: T_15_00 },
      gracePeriodRange: { startMs: T_15_00, endMs: T_15_30 },
      monitoringEndsAtMs: T_15_30,
    });
    expect(windows[1]).toMatchObject({
      wrongPrice: createMoney(12_500, "USD"),
      sourceChangeId: "c3",
      certainRange: { startMs: T_16_00, endMs: T_17_00 },
      gracePeriodRange: { startMs: T_17_00, endMs: T_17_00 + 30 * MINUTE_MS },
      monitoringEndsAtMs: T_17_00 + 30 * MINUTE_MS,
    });
  });

  it("places the grace period immediately after validTo.latestMs when change times are uncertain", () => {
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

    expect(windows).toHaveLength(1);
    const win = windows[0];
    if (win === undefined) {
      throw new Error("Expected one window");
    }

    expect(win.certainRange).toEqual({ startMs: T_14_00, endMs: T_15_30 });
    expect(win.uncertainRanges).toEqual([
      { startMs: T_13_00, endMs: T_14_00 },
      { startMs: T_15_30, endMs: T_16_00 },
    ]);
    expect(win.gracePeriodRange).toEqual({ startMs: T_16_00, endMs: T_17_00 });
    expect(win.monitoringEndsAtMs).toBe(T_17_00);

    expect(classifyTimestampInExposureWindow(win, T_13_00)).toBe("uncertain");
    expect(classifyTimestampInExposureWindow(win, T_14_00)).toBe("certain");
    expect(classifyTimestampInExposureWindow(win, T_15_30)).toBe("uncertain");
    expect(classifyTimestampInExposureWindow(win, T_16_00)).toBe("grace_period");
    expect(classifyTimestampInExposureWindow(win, T_17_00)).toBe("outside");
  });

  it("handles an open (unfixed) wrong price with no grace period yet and incomplete monitoring", () => {
    const intervals = buildPriceHistory(BASE_SNAPSHOT, [
      { id: "c1", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
    ]);

    const windows = calculateExposureWindows(intervals, {
      intendedPrice: createMoney(10_000, "USD"),
    });

    expect(windows).toEqual([
      {
        variantId: "var_1",
        wrongPrice: createMoney(11_000, "USD"),
        intendedPrice: createMoney(10_000, "USD"),
        sourceChangeId: "c1",
        validFrom: { earliestMs: T_14_00, latestMs: T_14_00 },
        validTo: null,
        certainRange: { startMs: T_14_00, endMs: null },
        uncertainRanges: [],
        gracePeriodRange: null,
        isOpen: true,
        monitoringEndsAtMs: null,
      },
    ]);

    const win = windows[0];
    if (win === undefined) {
      throw new Error("Expected open window");
    }
    expect(classifyTimestampInExposureWindow(win, T_18_00)).toBe("certain");
    expect(isExposureWindowMonitoringComplete(win, T_18_00)).toBe(false);
  });

  it("omits gracePeriodRange when gracePeriodMs is 0", () => {
    const intervals = buildPriceHistory(BASE_SNAPSHOT, [
      { id: "c1", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
      { id: "c2", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_16_00 },
    ]);

    const windows = calculateExposureWindows(intervals, {
      intendedPrice: createMoney(10_000, "USD"),
      gracePeriodMs: 0,
    });

    expect(windows[0]?.gracePeriodRange).toBeNull();
    expect(windows[0]?.monitoringEndsAtMs).toBe(T_16_00);
  });

  it("excludes legitimate price changes via includedChangeIds and older prices via incidentRange", () => {
    // 12:00 old price $90 -> 13:00 legitimate price $100 -> 14:00 wrong $110 ->
    // 15:00 legitimate flash sale $80 -> 16:00 wrong $120 -> 17:00 fixed $100
    const intervals = buildPriceHistory(
      { variantId: "var_1", price: createMoney(9_000, "USD"), capturedAtMs: T_12_00 },
      [
        {
          id: "legit_raise",
          variantId: "var_1",
          newPrice: createMoney(10_000, "USD"),
          changedAtMs: T_13_00,
        },
        {
          id: "bad_1",
          variantId: "var_1",
          newPrice: createMoney(11_000, "USD"),
          changedAtMs: T_14_00,
        },
        {
          id: "legit_sale",
          variantId: "var_1",
          newPrice: createMoney(8_000, "USD"),
          changedAtMs: T_15_00,
        },
        {
          id: "bad_2",
          variantId: "var_1",
          newPrice: createMoney(12_000, "USD"),
          changedAtMs: T_16_00,
        },
        {
          id: "fix",
          variantId: "var_1",
          newPrice: createMoney(10_000, "USD"),
          changedAtMs: T_17_00,
        },
      ],
    );

    const byChangeIds = calculateExposureWindows(intervals, {
      intendedPrice: createMoney(10_000, "USD"),
      includedChangeIds: ["bad_1", "bad_2"],
    });
    expect(byChangeIds.map((w) => w.sourceChangeId)).toEqual(["bad_1", "bad_2"]);

    const byIncidentRange = calculateExposureWindows(intervals, {
      intendedPrice: createMoney(10_000, "USD"),
      incidentRange: { startMs: T_13_00, endMs: null },
    });
    // Excludes pre-incident $90 interval [12:00, 13:00).
    expect(byIncidentRange.map((w) => w.sourceChangeId)).toEqual(["bad_1", "legit_sale", "bad_2"]);
  });

  it("rejects mismatched currencies, mixed variants, negative grace periods, and invalid ranges", () => {
    const intervals = buildPriceHistory(BASE_SNAPSHOT, [
      { id: "c1", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
    ]);

    expect(() =>
      calculateExposureWindows(intervals, { intendedPrice: createMoney(10_000, "EUR") }),
    ).toThrow(CurrencyMismatchError);

    expect(() =>
      calculateExposureWindows(intervals, {
        intendedPrice: createMoney(10_000, "USD"),
        gracePeriodMs: -1,
      }),
    ).toThrow(RangeError);

    expect(() =>
      calculateExposureWindows(intervals, {
        intendedPrice: createMoney(10_000, "USD"),
        incidentRange: { startMs: T_16_00, endMs: T_14_00 },
      }),
    ).toThrow(RangeError);

    const otherVariantIntervals = buildPriceHistory(
      { variantId: "var_2", price: createMoney(10_000, "USD"), capturedAtMs: T_12_00 },
      [],
    );
    expect(() =>
      calculateExposureWindows([...intervals, ...otherVariantIntervals], {
        intendedPrice: createMoney(10_000, "USD"),
      }),
    ).toThrow(RangeError);
  });

  describe("properties", () => {
    it("produces pairwise-disjoint certain, uncertain, and grace ranges and never emits intended-price windows", async () => {
      const changesArb = fc
        .uniqueArray(
          fc.record({
            latestOffsetMs: fc.integer({ min: 1, max: 100_000 }),
            uncertaintyWidthMs: fc.integer({ min: 0, max: 10_000 }),
            amount: fc.constantFrom(9_000, 10_000, 11_000, 12_500),
          }),
          { selector: (e) => e.latestOffsetMs, maxLength: 15 },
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

      await fc.assert(
        fc.property(
          changesArb,
          fc.integer({ min: 0, max: 7_200_000 }),
          (changes, gracePeriodMs) => {
            const intendedPrice = createMoney(10_000, "USD");
            const intervals = buildPriceHistory(BASE_SNAPSHOT, changes);
            const windows = calculateExposureWindows(intervals, {
              intendedPrice,
              gracePeriodMs,
            });

            for (const win of windows) {
              expect(isEqualMoney(win.wrongPrice, intendedPrice)).toBe(false);

              if (win.isOpen) {
                expect(win.validTo).toBeNull();
                expect(win.gracePeriodRange).toBeNull();
                expect(win.monitoringEndsAtMs).toBeNull();
                continue;
              }

              expect(win.validTo).not.toBeNull();
              if (win.validTo === null) {
                continue;
              }

              expect(win.monitoringEndsAtMs).toBe(win.validTo.latestMs + gracePeriodMs);

              const closedSegments = [
                ...(win.certainRange !== null && win.certainRange.endMs !== null
                  ? [{ startMs: win.certainRange.startMs, endMs: win.certainRange.endMs }]
                  : []),
                ...win.uncertainRanges,
                ...(win.gracePeriodRange !== null ? [win.gracePeriodRange] : []),
              ].sort((a, b) => a.startMs - b.startMs);

              // Every segment is non-empty and disjoint from the next.
              for (let i = 0; i < closedSegments.length; i += 1) {
                const seg = closedSegments[i];
                if (seg === undefined) {
                  continue;
                }
                expect(seg.startMs).toBeLessThan(seg.endMs);
                const next = closedSegments[i + 1];
                if (next !== undefined) {
                  expect(seg.endMs).toBeLessThanOrEqual(next.startMs);
                }
              }
            }
          },
        ),
      );
    });
  });
});
