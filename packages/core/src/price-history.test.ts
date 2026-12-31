import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createMoney, CurrencyMismatchError, isEqualMoney } from "./money.js";
import {
  buildPriceHistory,
  ConflictingPriceChangeError,
  getPriceIntervalAt,
  type PriceChange,
  type PriceSnapshot,
} from "./price-history.js";

const T_12_00 = Date.UTC(2026, 11, 30, 12, 0, 0);
const T_13_00 = Date.UTC(2026, 11, 30, 13, 0, 0);
const T_14_00 = Date.UTC(2026, 11, 30, 14, 0, 0);
const T_15_00 = Date.UTC(2026, 11, 30, 15, 0, 0);
const T_16_00 = Date.UTC(2026, 11, 30, 16, 0, 0);
const T_17_00 = Date.UTC(2026, 11, 30, 17, 0, 0);

const BASE_SNAPSHOT: PriceSnapshot = {
  variantId: "var_1",
  price: createMoney(10_000, "USD"),
  capturedAtMs: T_12_00,
};

describe("Price history intervals", () => {
  it("returns one open-ended interval from a snapshot with no changes", () => {
    const intervals = buildPriceHistory(BASE_SNAPSHOT, []);

    expect(intervals).toEqual([
      {
        variantId: "var_1",
        price: createMoney(10_000, "USD"),
        validFromMs: T_12_00,
        validToMs: null,
        sourceChangeId: null,
      },
    ]);
  });

  it("builds contiguous half-open intervals across multiple changes, including two wrong-price periods", () => {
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
        validFromMs: T_12_00,
        validToMs: T_14_00,
        sourceChangeId: null,
      },
      {
        variantId: "var_1",
        price: createMoney(11_000, "USD"),
        validFromMs: T_14_00,
        validToMs: T_15_00,
        sourceChangeId: "c1",
      },
      {
        variantId: "var_1",
        price: createMoney(10_000, "USD"),
        validFromMs: T_15_00,
        validToMs: T_16_00,
        sourceChangeId: "c2",
      },
      {
        variantId: "var_1",
        price: createMoney(12_500, "USD"),
        validFromMs: T_16_00,
        validToMs: T_17_00,
        sourceChangeId: "c3",
      },
      {
        variantId: "var_1",
        price: createMoney(10_000, "USD"),
        validFromMs: T_17_00,
        validToMs: null,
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
      // Repeated delivery without an id at the same timestamp
      { variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
      // Redundant scheduled check seeing the same $110.00 price later
      {
        id: "c1_check",
        variantId: "var_1",
        newPrice: createMoney(11_000, "USD"),
        changedAtMs: T_15_00,
      },
      { id: "c1", variantId: "var_1", newPrice: createMoney(11_000, "USD"), changedAtMs: T_14_00 },
      { id: "c2", variantId: "var_1", newPrice: createMoney(10_000, "USD"), changedAtMs: T_16_00 },
      // Duplicate at exact snapshot time with identical price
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
        validFromMs: T_12_00,
        validToMs: T_14_00,
        sourceChangeId: null,
      },
      {
        variantId: "var_1",
        price: createMoney(11_000, "USD"),
        validFromMs: T_14_00,
        validToMs: null,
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

  it("throws ConflictingPriceChangeError for contradictory simultaneous changes or reused ids", () => {
    // Two different prices at the exact same millisecond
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

    // Different price at exact snapshot timestamp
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

    // Same id with different payload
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
    // Generate changes at distinct timestamps so there are no same-millisecond price conflicts.
    const uniqueTimestampChangesArb = fc
      .uniqueArray(
        fc.record({
          offsetMs: fc.integer({ min: 1, max: 100_000 }),
          amount: fc.integer({ min: 0, max: 500_000 }),
          idNum: fc.integer({ min: 1, max: 10_000 }),
        }),
        { selector: (entry) => entry.offsetMs, maxLength: 20 },
      )
      .map((entries): readonly PriceChange[] =>
        entries.map((entry, index) => ({
          id: `chg_${String(index)}_${String(entry.idNum)}`,
          variantId: "var_1",
          newPrice: createMoney(entry.amount, "USD"),
          changedAtMs: T_12_00 + entry.offsetMs,
        })),
      );

    it("produces the exact same intervals regardless of arrival order or duplicate deliveries", async () => {
      await fc.assert(
        fc.property(
          uniqueTimestampChangesArb,
          fc.array(fc.nat(), { maxLength: 40 }),
          fc.integer({ min: 1, max: 100 }),
          (changes, duplicateIndexes, shuffleSeed) => {
            const baseline = buildPriceHistory(BASE_SNAPSHOT, changes);

            // Duplicate a subset of changes and permute deterministically from the generated seed.
            const withDuplicates: PriceChange[] = [...changes];
            if (changes.length > 0) {
              for (const index of duplicateIndexes) {
                const picked = changes[index % changes.length];
                if (picked !== undefined) {
                  withDuplicates.push({ ...picked });
                }
              }
            }

            const shuffled = [...withDuplicates].sort((a, b) => {
              const hashA = (a.changedAtMs * 31 + shuffleSeed) % 997;
              const hashB = (b.changedAtMs * 31 + shuffleSeed) % 997;
              return hashA - hashB;
            });

            expect(buildPriceHistory(BASE_SNAPSHOT, shuffled)).toEqual(baseline);
          },
        ),
      );
    });

    it("always outputs contiguous, non-empty intervals with distinct consecutive prices", async () => {
      await fc.assert(
        fc.property(uniqueTimestampChangesArb, (changes) => {
          const intervals = buildPriceHistory(BASE_SNAPSHOT, changes);

          expect(intervals.length).toBeGreaterThanOrEqual(1);
          const first = intervals[0];
          const last = intervals[intervals.length - 1];
          expect(first?.validFromMs).toBe(BASE_SNAPSHOT.capturedAtMs);
          expect(first?.price).toEqual(BASE_SNAPSHOT.price);
          expect(last?.validToMs).toBeNull();

          for (let i = 0; i < intervals.length - 1; i += 1) {
            const current = intervals[i];
            const next = intervals[i + 1];
            if (current === undefined || next === undefined) {
              throw new Error("Expected contiguous intervals");
            }

            expect(current.validToMs).toBe(next.validFromMs);
            expect(current.validToMs).toBeGreaterThan(current.validFromMs);
            expect(isEqualMoney(current.price, next.price)).toBe(false);
          }
        }),
      );
    });
  });
});
