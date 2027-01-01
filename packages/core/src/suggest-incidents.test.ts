import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createMoney, CurrencyMismatchError } from "./money.js";
import { createBasisPoints } from "./percentage.js";
import { buildPriceHistory, ConflictingPriceChangeError } from "./price-history.js";
import {
  DEFAULT_INCIDENT_SUGGESTION_SETTINGS,
  extractObservedChanges,
  suggestIncidents,
  type ObservedPriceChange,
} from "./suggest-incidents.js";

const MINUTE_MS = 60 * 1_000;
const T_14_00 = Date.UTC(2026, 11, 30, 14, 0, 0);

function makeBulkChanges(
  count: number,
  startMs: number,
  stepMs: number,
  oldAmount = 10_000,
  newAmount = 11_000,
  idPrefix = "chg",
): ObservedPriceChange[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${idPrefix}_${String(idx)}`,
    variantId: `var_${String(idx)}`,
    previousPrice: createMoney(oldAmount, "USD"),
    newPrice: createMoney(newAmount, "USD"),
    changedAtMs: startMs + idx * stepMs,
  }));
}

describe("Suggest incidents from unusual changes", () => {
  it("returns no suggestions when changes stay below default bulk and percentage thresholds", () => {
    // 19 distinct variants (below 20) each moving +10% (below 30%)
    const changes = makeBulkChanges(19, T_14_00, 1_000, 10_000, 11_000);
    expect(suggestIncidents(changes)).toEqual([]);
  });

  it("suggests a bulk incident when 20 distinct variants change within 10 minutes", () => {
    const changes = makeBulkChanges(20, T_14_00, 1_000, 10_000, 11_000);
    const suggestions = suggestIncidents(changes);

    expect(suggestions).toHaveLength(1);
    const suggestion = suggestions[0];
    expect(suggestion?.status).toBe("suggested");
    expect(suggestion?.triggers).toEqual(["bulk_price_change"]);
    expect(suggestion?.affectedVariantIds).toHaveLength(20);
    expect(suggestion?.prefilledIntendedPrices["var_0"]).toEqual(createMoney(10_000, "USD"));
    expect(suggestion?.windowStartMs).toBe(T_14_00);
    expect(suggestion?.windowEndMs).toBe(T_14_00 + 19_000 + 1);
  });

  it("counts distinct variants rather than repeated changes on one variant for bulk detection", () => {
    // 25 small 5% oscillations on the SAME variant should not trigger a 20-variant bulk incident
    const changes: ObservedPriceChange[] = Array.from({ length: 25 }, (_, idx) => ({
      id: `osc_${String(idx)}`,
      variantId: "var_single",
      previousPrice: createMoney(idx % 2 === 0 ? 10_000 : 10_500, "USD"),
      newPrice: createMoney(idx % 2 === 0 ? 10_500 : 10_000, "USD"),
      changedAtMs: T_14_00 + idx * 1_000,
    }));

    expect(suggestIncidents(changes)).toEqual([]);
  });

  it("suggests a large-move incident at exactly 30% up or down, and not at 29.99%", () => {
    const justBelow: ObservedPriceChange = {
      id: "below",
      variantId: "var_1",
      previousPrice: createMoney(10_000, "USD"),
      newPrice: createMoney(12_999, "USD"),
      changedAtMs: T_14_00,
    };
    expect(suggestIncidents([justBelow])).toEqual([]);

    const exactUp: ObservedPriceChange = {
      id: "up30",
      variantId: "var_1",
      previousPrice: createMoney(10_000, "USD"),
      newPrice: createMoney(13_000, "USD"),
      changedAtMs: T_14_00,
    };
    const exactDown: ObservedPriceChange = {
      id: "down30",
      variantId: "var_2",
      previousPrice: createMoney(10_000, "USD"),
      newPrice: createMoney(7_000, "USD"),
      changedAtMs: T_14_00 + 60_000,
    };
    const fromZero: ObservedPriceChange = {
      id: "from_zero",
      variantId: "var_3",
      previousPrice: createMoney(0, "USD"),
      newPrice: createMoney(1_000, "USD"),
      changedAtMs: T_14_00 + 120_000,
    };

    const suggestions = suggestIncidents([exactDown, fromZero, exactUp]);
    expect(suggestions).toHaveLength(3);
    expect(suggestions.map((s) => s.changes[0]?.id)).toEqual(["up30", "down30", "from_zero"]);
    for (const suggestion of suggestions) {
      expect(suggestion.status).toBe("suggested");
      expect(suggestion.triggers).toEqual(["large_price_move"]);
    }
    expect(suggestions[0]?.prefilledIntendedPrices["var_1"]).toEqual(createMoney(10_000, "USD"));
    expect(suggestions[1]?.prefilledIntendedPrices["var_2"]).toEqual(createMoney(10_000, "USD"));
    expect(suggestions[2]?.prefilledIntendedPrices["var_3"]).toEqual(createMoney(0, "USD"));
  });

  it("reads bulk and percentage thresholds from settings", () => {
    const changes = makeBulkChanges(3, T_14_00, 10_000, 10_000, 11_000);

    // Below defaults -> nothing suggested
    expect(suggestIncidents(changes)).toEqual([]);

    // Custom bulk threshold of 3 variants in 1 minute -> suggested
    const bulkCustom = suggestIncidents(changes, {
      bulkVariantThreshold: 3,
      bulkWindowMs: MINUTE_MS,
    });
    expect(bulkCustom).toHaveLength(1);
    expect(bulkCustom[0]?.triggers).toEqual(["bulk_price_change"]);

    // Custom tight bulk window of 15 seconds (only 2 variants per 15s) -> not suggested
    const tightWindow = suggestIncidents(changes, {
      bulkVariantThreshold: 3,
      bulkWindowMs: 15_000,
    });
    expect(tightWindow).toEqual([]);

    // Custom percentage threshold of 10% (1_000 bps) -> flags each 10% change
    const lowPctThreshold = suggestIncidents(changes, {
      bulkVariantThreshold: 50,
      largePriceMoveBasisPoints: createBasisPoints(1_000),
    });
    expect(lowPctThreshold).toHaveLength(3);
    expect(lowPctThreshold.every((s) => s.triggers.includes("large_price_move"))).toBe(true);
  });

  it("merges overlapping bulk bursts, separates distinct bursts, and combines triggers without duplicates", () => {
    // Burst 1: 4 variants spaced 20s apart (with threshold 3 in 60s, overlapping windows merge into 1)
    // Includes one 50% jump so triggers includes both bulk_price_change and large_price_move.
    const burst1 = makeBulkChanges(4, T_14_00, 20_000, 10_000, 11_000, "b1");
    burst1[2] = {
      id: "b1_2",
      variantId: "var_2",
      previousPrice: createMoney(10_000, "USD"),
      newPrice: createMoney(15_000, "USD"),
      changedAtMs: T_14_00 + 40_000,
    };

    // Burst 2: 3 variants 2 hours later
    const burst2 = makeBulkChanges(3, T_14_00 + 120 * MINUTE_MS, 5_000, 5_000, 5_500, "b2");

    const suggestions = suggestIncidents([...burst2, ...burst1], {
      bulkVariantThreshold: 3,
      bulkWindowMs: MINUTE_MS,
      largePriceMoveBasisPoints: createBasisPoints(3_000),
    });

    expect(suggestions).toHaveLength(2);
    expect(suggestions[0]?.triggers).toEqual(["bulk_price_change", "large_price_move"]);
    expect(suggestions[0]?.changes).toHaveLength(4);
    expect(suggestions[1]?.triggers).toEqual(["bulk_price_change"]);
    expect(suggestions[1]?.changes).toHaveLength(3);
  });

  it("prefills intended prices from each variant's earliest change before the incident", () => {
    const changes: readonly ObservedPriceChange[] = [
      {
        id: "c1",
        variantId: "var_1",
        previousPrice: createMoney(10_000, "USD"),
        newPrice: createMoney(11_000, "USD"),
        changedAtMs: T_14_00,
      },
      {
        id: "c2",
        variantId: "var_2",
        previousPrice: createMoney(5_000, "USD"),
        newPrice: createMoney(5_500, "USD"),
        changedAtMs: T_14_00 + 1_000,
      },
      // var_1 changed a second time inside the same burst; intended price must still be $100.00
      {
        id: "c3",
        variantId: "var_1",
        previousPrice: createMoney(11_000, "USD"),
        newPrice: createMoney(12_000, "USD"),
        changedAtMs: T_14_00 + 2_000,
      },
    ];

    const suggestions = suggestIncidents(changes, { bulkVariantThreshold: 2 });
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]?.prefilledIntendedPrices).toEqual({
      var_1: createMoney(10_000, "USD"),
      var_2: createMoney(5_000, "USD"),
    });
  });

  it("extracts observed changes from built price history intervals", () => {
    const intervals = buildPriceHistory(
      { variantId: "var_1", price: createMoney(10_000, "USD"), capturedAtMs: T_14_00 - MINUTE_MS },
      [
        {
          id: "bad_jump",
          variantId: "var_1",
          newPrice: createMoney(15_000, "USD"),
          changedAtMs: T_14_00,
        },
        {
          id: "fix",
          variantId: "var_1",
          newPrice: createMoney(10_000, "USD"),
          changedAtMs: T_14_00 + 30 * MINUTE_MS,
        },
      ],
    );

    const observed = extractObservedChanges(intervals);
    expect(observed).toEqual([
      {
        id: "bad_jump",
        variantId: "var_1",
        previousPrice: createMoney(10_000, "USD"),
        newPrice: createMoney(15_000, "USD"),
        changedAtMs: T_14_00,
      },
      {
        id: "fix",
        variantId: "var_1",
        previousPrice: createMoney(15_000, "USD"),
        newPrice: createMoney(10_000, "USD"),
        changedAtMs: T_14_00 + 30 * MINUTE_MS,
      },
    ]);

    const suggestions = suggestIncidents(observed);
    // +50% up and -33.33% down both exceed 30%
    expect(suggestions).toHaveLength(2);
  });

  it("ignores no-op changes and rejects invalid settings, currency mismatches, or conflicting ids", () => {
    expect(
      suggestIncidents([
        {
          id: "noop",
          variantId: "var_1",
          previousPrice: createMoney(10_000, "USD"),
          newPrice: createMoney(10_000, "USD"),
          changedAtMs: T_14_00,
        },
      ]),
    ).toEqual([]);

    expect(() => suggestIncidents([], { bulkVariantThreshold: 0 })).toThrow(RangeError);
    expect(() => suggestIncidents([], { bulkWindowMs: 0 })).toThrow(RangeError);
    expect(() => suggestIncidents([], { largePriceMoveBasisPoints: 0 })).toThrow(RangeError);

    expect(() =>
      suggestIncidents([
        {
          id: "bad_cur",
          variantId: "var_1",
          previousPrice: createMoney(10_000, "USD"),
          newPrice: createMoney(11_000, "EUR"),
          changedAtMs: T_14_00,
        },
      ]),
    ).toThrow(CurrencyMismatchError);

    expect(() =>
      suggestIncidents([
        {
          id: "dup",
          variantId: "var_1",
          previousPrice: createMoney(10_000, "USD"),
          newPrice: createMoney(11_000, "USD"),
          changedAtMs: T_14_00,
        },
        {
          id: "dup",
          variantId: "var_1",
          previousPrice: createMoney(10_000, "USD"),
          newPrice: createMoney(12_000, "USD"),
          changedAtMs: T_14_00,
        },
      ]),
    ).toThrow(ConflictingPriceChangeError);

    // Default settings match PRD section 16
    expect(DEFAULT_INCIDENT_SUGGESTION_SETTINGS).toEqual({
      bulkVariantThreshold: 20,
      bulkWindowMs: 10 * 60 * 1_000,
      largePriceMoveBasisPoints: 3_000,
    });
  });

  describe("properties", () => {
    it("is independent of arrival order and duplicate deliveries, and never auto-confirms suggestions", async () => {
      const changesArb = fc
        .array(
          fc.record({
            variantIdx: fc.integer({ min: 0, max: 12 }),
            oldAmount: fc.integer({ min: 100, max: 50_000 }),
            newAmount: fc.integer({ min: 100, max: 50_000 }),
            offsetMs: fc.integer({ min: 0, max: 300_000 }),
          }),
          { maxLength: 25 },
        )
        .map((entries): readonly ObservedPriceChange[] =>
          entries.map((entry, idx) => ({
            id: `chg_${String(idx)}`,
            variantId: `var_${String(entry.variantIdx)}`,
            previousPrice: createMoney(entry.oldAmount, "USD"),
            newPrice: createMoney(entry.newAmount, "USD"),
            changedAtMs: T_14_00 + entry.offsetMs,
          })),
        );

      await fc.assert(
        fc.property(
          changesArb,
          fc.integer({ min: 2, max: 10 }),
          fc.integer({ min: 1_000, max: 120_000 }),
          fc.integer({ min: 500, max: 5_000 }),
          fc.integer({ min: 1, max: 100 }),
          (changes, bulkThreshold, bulkWindowMs, pctBps, shuffleSeed) => {
            const settings = {
              bulkVariantThreshold: bulkThreshold,
              bulkWindowMs,
              largePriceMoveBasisPoints: pctBps,
            };

            const baseline = suggestIncidents(changes, settings);

            const duplicatedAndShuffled = [...changes, ...changes.slice(0, 5)].sort((a, b) => {
              const hashA = (a.changedAtMs * 31 + shuffleSeed) % 997;
              const hashB = (b.changedAtMs * 31 + shuffleSeed) % 997;
              return hashA - hashB;
            });

            const reordered = suggestIncidents(duplicatedAndShuffled, settings);
            expect(reordered).toEqual(baseline);

            for (const suggestion of baseline) {
              expect(suggestion.status).toBe("suggested");
              expect(suggestion.triggers.length).toBeGreaterThanOrEqual(1);
              expect(suggestion.reason.trim().length).toBeGreaterThan(0);
              for (const variantId of suggestion.affectedVariantIds) {
                expect(suggestion.prefilledIntendedPrices[variantId]).toBeDefined();
              }
            }
          },
        ),
      );
    });
  });
});
