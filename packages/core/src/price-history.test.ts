import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createMoney, CurrencyMismatchError, isEqualMoney } from "./money.js";
import {
  buildPriceHistory,
  ConflictingPriceChangeError,
  getIntervalCertaintyAt,
  getPossiblePriceIntervalsAt,
  getPriceIntervalAt,
  type PriceChange,
  type PriceSnapshot,
} from "./price-history.js";

const T_12_00 = Date.UTC(2026, 11, 30, 12, 0, 0);
const T_13_00 = Date.UTC(2026, 11, 30, 13, 0, 0);
const T_13_30 = Date.UTC(2026, 11, 30, 13, 30, 0);
const T_14_00 = Date.UTC(2026, 11, 30, 14, 0, 0);
const T_14_30 = Date.UTC(2026, 11, 30, 14, 30, 0);
const T_15_00 = Date.UTC(2026, 11, 30, 15, 0, 0);
const T_15_30 = Date.UTC(2026, 11, 30, 15, 30, 0);
const T_16_00 = Date.UTC(2026, 11, 30, 16, 0, 0);
const T_17_00 = Date.UTC(2026, 11, 30, 17, 0, 0);

const BASE_SNAPSHOT: PriceSnapshot = {
  variantId: "var_1",
  price: createMoney(10_000, "USD"),
  capturedAtMs: T_12_00,
};

function exactBounds(ms: number) {
  return { earliestMs: ms, latestMs: ms };
}

describe("Price history intervals", () => {
  it("returns one open-ended certain interval from a snapshot with no changes", () => {
    const intervals = buildPriceHistory(BASE_SNAPSHOT, []);

    expect(intervals).toEqual([
      {
        variantId: "var_1",
        price: createMoney(10_000, "USD"),
        validFrom: exactBounds(T_12_00),
        validTo: null,
        certainRange: { startMs: T_12_00, endMs: null },
        uncertainRanges: [],
        sourceChangeId: null,
      },
    ]);
  });

  it("builds contiguous half-open intervals across multiple exact changes, including two wrong-price periods", () => {
    const changes: readonly PriceChange[] = [
      { id: "c1", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
      { id: "c2", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_15_00 },
      { id: "c3", variantId: "var_1", newPrice: createMoney(12_500, "USD"), changedAtMs: T_16_00 },
      { id: "c4", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_17_00 },
    ];

    const intervals = buildPriceHistory(BASE_SNAPSHOT, changes);

    expect(intervals).toEqual([
      {
        variantId: "var_1",
        price: createMoney(10_000, "USD"),
        validFrom: exactBounds(T_12_00),
        validTo: exactBounds(T_14_00),
        certainRange: { startMs: T_12_00, endMs: T_14_00 },
        uncertainRanges: [],
        sourceChangeId: null,
      },
      {
        variantId: "var_1",
        price: createMoney(11_000, "USD"),
        validFrom: exactBounds(T_14_00),
        validTo: exactBounds(T_15_00),
        certainRange: { startMs: T_14_00, endMs: T_15_00 },
        uncertainRanges: [],
        sourceChangeId: "c1",
      },
      {
        variantId: "var_1",
        price: createMoney(10_000, "USD"),
        validFrom: exactBounds(T_15_00),
        validTo: exactBounds(T_16_00),
        certainRange: { startMs: T_15_00, endMs: T_16_00 },
        uncertainRanges: [],
        sourceChangeId: "c2",
      },
      {
        variantId: "var_1",
        price: createMoney(12_500, "USD"),
        validFrom: exactBounds(T_16_00),
        validTo: exactBounds(T_17_00),
        certainRange: { startMs: T_16_00, endMs: T_17_00 },
        uncertainRanges: [],
        sourceChangeId: "c3",
      },
      {
        variantId: "var_1",
        price: createMoney(10_000, "USD"),
        validFrom: exactBounds(T_17_00),
        validTo: null,
        certainRange: { startMs: T_17_00, endMs: null },
        uncertainRanges: [],
        sourceChangeId: "c4",
      },
    ]);
  });

  it("gives the exact same result when changes arrive out of order or repeated", () => {
    const ordered: readonly PriceChange[] = [
      { id: "c1", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
      { id: "c2", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_16_00 },
    ];

    const messy: readonly PriceChange[] = [
      { id: "c2", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_16_00 },
      { variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
      {
        id: "c1_check",
        variantId: "var_1",
        newPrice: createMoney(11_000, "USD"),
        changedAtMs: T_15_00,
      },
      { id: "c1", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
      { id: "c2", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_16_00 },
      { variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_12_00 },
    ];

    expect(buildPriceHistory(BASE_SNAPSHOT, messy)).toEqual(
      buildPriceHistory(BASE_SNAPSHOT, ordered),
    );
  });

  it("ignores changes strictly before the snapshot timestamp", () => {
    const beforeSnapshot = T_12_00 - 60_000;
    const intervals = buildPriceHistory(BASE_SNAPSHOT, [
      {
        id: "old",
        variantId: "var_1",
        newPrice: createMoney(8_000, "USD"),
        changedAtMs: beforeSnapshot,
      },
      { id: "c1", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
    ]);

    expect(intervals).toEqual([
      {
        variantId: "var_1",
        price: createMoney(10_000, "USD"),
        validFrom: exactBounds(T_12_00),
        validTo: exactBounds(T_14_00),
        certainRange: { startMs: T_12_00, endMs: T_14_00 },
        uncertainRanges: [],
        sourceChangeId: null,
      },
      {
        variantId: "var_1",
        price: createMoney(11_000, "USD"),
        validFrom: exactBounds(T_14_00),
        validTo: null,
        certainRange: { startMs: T_14_00, endMs: null },
        uncertainRanges: [],
        sourceChangeId: "c1",
      },
    ]);
  });

  it("looks up active price intervals with half-open boundaries", () => {
    const intervals = buildPriceHistory(BASE_SNAPSHOT, [
      { id: "c1", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
      { id: "c2", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_16_00 },
    ]);

    expect(getPriceIntervalAt(intervals, T_12_00 - 1)).toBeUndefined();
    expect(getPriceIntervalAt(intervals, T_12_00)?.price).toEqual(createMoney(10_000, "USD"));
    expect(getPriceIntervalAt(intervals, T_14_00 - 1)?.price).toEqual(createMoney(10_000, "USD"));
    // Exact transition instant belongs to the new interval [14:00, 16:00).
    expect(getPriceIntervalAt(intervals, T_14_00)?.price).toEqual(createMoney(11_000, "USD"));
    expect(getPriceIntervalAt(intervals, T_16_00 - 1)?.price).toEqual(createMoney(11_000, "USD"));
    expect(getPriceIntervalAt(intervals, T_16_00)?.price).toEqual(createMoney(10_000, "USD"));
    expect(getPriceIntervalAt(intervals, T_17_00)?.price).toEqual(createMoney(10_000, "USD"));
  });

  describe("uncertain change times", () => {
    it("reports leading and trailing uncertain parts alongside the certain core", () => {
      const intervals = buildPriceHistory(BASE_SNAPSHOT, [
        {
          id: "check_wrong",
          variantId: "var_1",
          newPrice: createMoney(11_000, "USD"),
          earliestChangedAtMs: T_13_00,
          latestChangedAtMs: T_14_00,
        },
        {
          id: "check_fixed",
          variantId: "var_1",
          newPrice: createMoney(10_000, "USD"),
          earliestChangedAtMs: T_15_30,
          latestChangedAtMs: T_16_00,
        },
      ]);

      expect(intervals).toEqual([
        {
          variantId: "var_1",
          price: createMoney(10_000, "USD"),
          validFrom: exactBounds(T_12_00),
          validTo: { earliestMs: T_13_00, latestMs: T_14_00 },
          certainRange: { startMs: T_12_00, endMs: T_13_00 },
          uncertainRanges: [{ startMs: T_13_00, endMs: T_14_00 }],
          sourceChangeId: null,
        },
        {
          variantId: "var_1",
          price: createMoney(11_000, "USD"),
          validFrom: { earliestMs: T_13_00, latestMs: T_14_00 },
          validTo: { earliestMs: T_15_30, latestMs: T_16_00 },
          certainRange: { startMs: T_14_00, endMs: T_15_30 },
          uncertainRanges: [
            { startMs: T_13_00, endMs: T_14_00 },
            { startMs: T_15_30, endMs: T_16_00 },
          ],
          sourceChangeId: "check_wrong",
        },
        {
          variantId: "var_1",
          price: createMoney(10_000, "USD"),
          validFrom: { earliestMs: T_15_30, latestMs: T_16_00 },
          validTo: null,
          certainRange: { startMs: T_16_00, endMs: null },
          uncertainRanges: [{ startMs: T_15_30, endMs: T_16_00 }],
          sourceChangeId: "check_fixed",
        },
      ]);

      const wrongInterval = intervals[1];
      if (wrongInterval === undefined) {
        throw new Error("Expected wrong interval");
      }

      // Certainty checks on the wrong-price interval
      expect(getIntervalCertaintyAt(wrongInterval, T_13_00 - 1)).toBe("outside");
      expect(getIntervalCertaintyAt(wrongInterval, T_13_00)).toBe("uncertain");
      expect(getIntervalCertaintyAt(wrongInterval, T_13_30)).toBe("uncertain");
      expect(getIntervalCertaintyAt(wrongInterval, T_14_00)).toBe("certain");
      expect(getIntervalCertaintyAt(wrongInterval, T_14_30)).toBe("certain");
      expect(getIntervalCertaintyAt(wrongInterval, T_15_30)).toBe("uncertain");
      expect(getIntervalCertaintyAt(wrongInterval, T_16_00)).toBe("outside");

      // During an uncertain transition, no single interval is certain, and both candidates are possible.
      expect(getPriceIntervalAt(intervals, T_13_30)).toBeUndefined();
      expect(getPossiblePriceIntervalsAt(intervals, T_13_30)).toEqual([
        { interval: intervals[0], certainty: "uncertain" },
        { interval: intervals[1], certainty: "uncertain" },
      ]);

      // Inside the certain core, only the wrong-price interval matches.
      expect(getPriceIntervalAt(intervals, T_14_30)).toEqual(wrongInterval);
      expect(getPossiblePriceIntervalsAt(intervals, T_14_30)).toEqual([
        { interval: wrongInterval, certainty: "certain" },
      ]);
    });

    it("reports certainRange as null when start and end uncertainties overlap", () => {
      const intervals = buildPriceHistory(BASE_SNAPSHOT, [
        {
          id: "c1",
          variantId: "var_1",
          newPrice: createMoney(11_000, "USD"),
          earliestChangedAtMs: T_13_00,
          latestChangedAtMs: T_15_00,
        },
        {
          id: "c2",
          variantId: "var_1",
          newPrice: createMoney(10_000, "USD"),
          earliestChangedAtMs: T_14_00,
          latestChangedAtMs: T_16_00,
        },
      ]);

      const wrongInterval = intervals[1];
      expect(wrongInterval?.certainRange).toBeNull();
      expect(wrongInterval?.uncertainRanges).toEqual([{ startMs: T_13_00, endMs: T_16_00 }]);
      expect(getPriceIntervalAt(intervals, T_14_30)).toBeUndefined();
    });

    it("keeps the exact webhook timestamp when a broader scheduled check observes the same price", () => {
      const webhookFirst: readonly PriceChange[] = [
        {
          id: "webhook",
          variantId: "var_1",
          newPrice: createMoney(11_000, "USD"),
          changedAtMs: T_13_30,
        },
        {
          id: "check",
          variantId: "var_1",
          newPrice: createMoney(11_000, "USD"),
          earliestChangedAtMs: T_13_00,
          latestChangedAtMs: T_14_00,
        },
      ];
      const checkFirst = [...webhookFirst].reverse();

      const resultA = buildPriceHistory(BASE_SNAPSHOT, webhookFirst);
      const resultB = buildPriceHistory(BASE_SNAPSHOT, checkFirst);

      expect(resultA).toEqual(resultB);
      expect(resultA[1]?.validFrom).toEqual(exactBounds(T_13_30));
      expect(resultA[1]?.uncertainRanges).toEqual([]);
      expect(resultA[1]?.certainRange).toEqual({ startMs: T_13_30, endMs: null });
    });

    it("clamps earliestChangedAtMs to snapshot.capturedAtMs when uncertainty straddles the snapshot", () => {
      const intervals = buildPriceHistory(BASE_SNAPSHOT, [
        {
          id: "c1",
          variantId: "var_1",
          newPrice: createMoney(11_000, "USD"),
          earliestChangedAtMs: T_12_00 - 30 * 60_000,
          latestChangedAtMs: T_13_00,
        },
      ]);

      expect(intervals[0]?.validTo).toEqual({ earliestMs: T_12_00, latestMs: T_13_00 });
      expect(intervals[0]?.certainRange).toBeNull();
      expect(intervals[0]?.uncertainRanges).toEqual([{ startMs: T_12_00, endMs: T_13_00 }]);
      expect(intervals[1]?.validFrom).toEqual({ earliestMs: T_12_00, latestMs: T_13_00 });
      expect(intervals[1]?.certainRange).toEqual({ startMs: T_13_00, endMs: null });
      expect(intervals[1]?.uncertainRanges).toEqual([{ startMs: T_12_00, endMs: T_13_00 }]);
    });

    it("rejects inverted uncertain bounds where earliestChangedAtMs > latestChangedAtMs", () => {
      expect(() =>
        buildPriceHistory(BASE_SNAPSHOT, [
          {
            id: "bad",
            variantId: "var_1",
            newPrice: createMoney(11_000, "USD"),
            earliestChangedAtMs: T_14_00,
            latestChangedAtMs: T_13_00,
          },
        ]),
      ).toThrow(RangeError);
    });
  });

  it("throws ConflictingPriceChangeError for contradictory simultaneous changes or reused ids", () => {
    expect(() =>
      buildPriceHistory(BASE_SNAPSHOT, [
        {
          id: "c1",
          variantId: "var_1",
          newPrice: createMoney(11_000, "USD"),
          changedAtMs: T_14_00,
        },
        {
          id: "c2",
          variantId: "var_1",
          newPrice: createMoney(12_000, "USD"),
          changedAtMs: T_14_00,
        },
      ]),
    ).toThrow(ConflictingPriceChangeError);

    expect(() =>
      buildPriceHistory(BASE_SNAPSHOT, [
        {
          id: "c1",
          variantId: "var_1",
          newPrice: createMoney(11_000, "USD"),
          earliestChangedAtMs: T_13_00,
          latestChangedAtMs: T_14_00,
        },
        {
          id: "c2",
          variantId: "var_1",
          newPrice: createMoney(12_000, "USD"),
          earliestChangedAtMs: T_13_30,
          latestChangedAtMs: T_14_00,
        },
      ]),
    ).toThrow(ConflictingPriceChangeError);

    expect(() =>
      buildPriceHistory(BASE_SNAPSHOT, [
        {
          id: "c0",
          variantId: "var_1",
          newPrice: createMoney(11_000, "USD"),
          changedAtMs: T_12_00,
        },
      ]),
    ).toThrow(ConflictingPriceChangeError);

    expect(() =>
      buildPriceHistory(BASE_SNAPSHOT, [
        {
          id: "dup",
          variantId: "var_1",
          newPrice: createMoney(11_000, "USD"),
          changedAtMs: T_14_00,
        },
        {
          id: "dup",
          variantId: "var_1",
          newPrice: createMoney(11_000, "USD"),
          changedAtMs: T_15_00,
        },
      ]),
    ).toThrow(ConflictingPriceChangeError);
  });

  it("rejects mismatched variants, mismatched currencies, and negative prices", () => {
    expect(() =>
      buildPriceHistory(BASE_SNAPSHOT, [
        {
          id: "wrong-var",
          variantId: "var_2",
          newPrice: createMoney(11_000, "USD"),
          changedAtMs: T_14_00,
        },
      ]),
    ).toThrow(RangeError);

    expect(() =>
      buildPriceHistory(BASE_SNAPSHOT, [
        {
          id: "wrong-cur",
          variantId: "var_1",
          newPrice: createMoney(11_000, "EUR"),
          changedAtMs: T_14_00,
        },
      ]),
    ).toThrow(CurrencyMismatchError);

    expect(() =>
      buildPriceHistory(
        { variantId: "var_1", price: createMoney(-100, "USD"), capturedAtMs: T_12_00 },
        [],
      ),
    ).toThrow(RangeError);

    expect(() =>
      buildPriceHistory(BASE_SNAPSHOT, [
        { variantId: "var_1", newPrice: createMoney(-1, "USD"), changedAtMs: T_13_00 },
      ]),
    ).toThrow(RangeError);
  });

  describe("properties", () => {
    // Generate mixed exact and uncertain changes with distinct observation times (latestMs).
    const mixedChangesArb = fc
      .uniqueArray(
        fc.record({
          latestOffsetMs: fc.integer({ min: 1, max: 100_000 }),
          uncertaintyWidthMs: fc.integer({ min: 0, max: 10_000 }),
          amount: fc.integer({ min: 0, max: 500_000 }),
          idNum: fc.integer({ min: 1, max: 10_000 }),
        }),
        { selector: (entry) => entry.latestOffsetMs, maxLength: 20 },
      )
      .map((entries): readonly PriceChange[] =>
        entries.map((entry, index) => {
          const latestMs = T_12_00 + entry.latestOffsetMs;
          const id = `chg_${String(index)}_${String(entry.idNum)}`;
          if (entry.uncertaintyWidthMs === 0) {
            return {
              id,
              variantId: "var_1",
              newPrice: createMoney(entry.amount, "USD"),
              changedAtMs: latestMs,
            };
          }
          return {
            id,
            variantId: "var_1",
            newPrice: createMoney(entry.amount, "USD"),
            earliestChangedAtMs: latestMs - entry.uncertaintyWidthMs,
            latestChangedAtMs: latestMs,
          };
        }),
      );

    it("produces the exact same intervals regardless of arrival order or duplicate deliveries", async () => {
      await fc.assert(
        fc.property(
          mixedChangesArb,
          fc.array(fc.nat(), { maxLength: 40 }),
          fc.integer({ min: 1, max: 100 }),
          (changes, duplicateIndexes, shuffleSeed) => {
            const baseline = buildPriceHistory(BASE_SNAPSHOT, changes);

            const withDuplicates: PriceChange[] = [...changes];
            if (changes.length > 0) {
              for (const index of duplicateIndexes) {
                const picked = changes[index % changes.length];
                if (picked !== undefined) {
                  withDuplicates.push({ ...picked });
                }
              }
            }

            const getLatest = (c: PriceChange) => c.changedAtMs ?? c.latestChangedAtMs;
            const shuffled = [...withDuplicates].sort((a, b) => {
              const hashA = (getLatest(a) * 31 + shuffleSeed) % 997;
              const hashB = (getLatest(b) * 31 + shuffleSeed) % 997;
              return hashA - hashB;
            });

            expect(buildPriceHistory(BASE_SNAPSHOT, shuffled)).toEqual(baseline);
          },
        ),
      );
    });

    it("produces valid disjoint certain/uncertain parts and never marks a timestamp certain in one interval while possible in another", async () => {
      await fc.assert(
        fc.property(
          mixedChangesArb,
          fc.array(fc.integer({ min: -500, max: 105_000 }), { maxLength: 20 }),
          (changes, probeOffsets) => {
            const intervals = buildPriceHistory(BASE_SNAPSHOT, changes);

            expect(intervals.length).toBeGreaterThanOrEqual(1);
            expect(intervals[intervals.length - 1]?.validTo).toBeNull();

            for (let i = 0; i < intervals.length; i += 1) {
              const interval = intervals[i];
              if (interval === undefined) {
                throw new Error("Expected interval");
              }

              // Every uncertain range must be non-empty.
              for (const uncertain of interval.uncertainRanges) {
                expect(uncertain.startMs).toBeLessThan(uncertain.endMs);
              }

              if (interval.validTo !== null) {
                const next = intervals[i + 1];
                expect(next?.validFrom).toEqual(interval.validTo);
                if (next !== undefined) {
                  expect(isEqualMoney(interval.price, next.price)).toBe(false);
                }

                // Closed certain + uncertain parts must partition [validFrom.earliestMs, validTo.latestMs).
                const closedSegments = [
                  ...(interval.certainRange !== null && interval.certainRange.endMs !== null
                    ? [
                        {
                          startMs: interval.certainRange.startMs,
                          endMs: interval.certainRange.endMs,
                        },
                      ]
                    : []),
                  ...interval.uncertainRanges,
                ].sort((a, b) => a.startMs - b.startMs);

                if (interval.validFrom.earliestMs < interval.validTo.latestMs) {
                  expect(closedSegments[0]?.startMs).toBe(interval.validFrom.earliestMs);
                  expect(closedSegments[closedSegments.length - 1]?.endMs).toBe(
                    interval.validTo.latestMs,
                  );
                  for (let s = 0; s < closedSegments.length - 1; s += 1) {
                    expect(closedSegments[s]?.endMs).toBe(closedSegments[s + 1]?.startMs);
                  }
                }
              }
            }

            // At any probed timestamp >= snapshot, either one unique interval is certain (and no others match),
            // or zero intervals are certain and at least one interval is uncertain.
            for (const offset of probeOffsets) {
              const timestamp = T_12_00 + offset;
              const matches = getPossiblePriceIntervalsAt(intervals, timestamp);
              const certainMatches = matches.filter((m) => m.certainty === "certain");

              if (timestamp < T_12_00) {
                expect(matches).toEqual([]);
              } else if (certainMatches.length > 0) {
                expect(certainMatches.length).toBe(1);
                expect(matches.length).toBe(1);
                expect(getPriceIntervalAt(intervals, timestamp)).toEqual(
                  certainMatches[0]?.interval,
                );
              } else {
                expect(matches.length).toBeGreaterThanOrEqual(1);
                expect(getPriceIntervalAt(intervals, timestamp)).toBeUndefined();
              }
            }
          },
        ),
      );
    });
  });
});
