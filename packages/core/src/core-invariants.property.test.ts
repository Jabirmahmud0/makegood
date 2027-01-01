import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { calculateExposureWindows } from "./exposure-window.js";
import { matchOrderLines, type OrderLineInput } from "./match-order-lines.js";
import { createMoney, isEqualMoney, type CurrencyCode } from "./money.js";
import { BASIS_POINTS_PER_HUNDRED_PERCENT, divideRoundHalfUp } from "./percentage.js";
import {
  buildPriceHistory,
  getIntervalCertaintyAt,
  getPriceIntervalAt,
  type PriceChange,
  type PriceSnapshot,
} from "./price-history.js";
import {
  calculateLineRefund,
  calculateOrderRefund,
  type LineDiscount,
  type LineRefundInput,
  type LineTax,
} from "./refund-amount.js";
import { suggestIncidents, type ObservedPriceChange } from "./suggest-incidents.js";

const MIN_CASES_PER_RULE = 1_000;
const CURRENCIES: readonly CurrencyCode[] = ["USD", "EUR", "GBP", "JPY", "CAD"];
const T_BASE = Date.UTC(2026, 11, 30, 12, 0, 0);

const currencyArb = fc.constantFrom(...CURRENCIES);

function lineDiscountsArb(currency: CurrencyCode): fc.Arbitrary<readonly LineDiscount[]> {
  return fc.array(
    fc.oneof(
      fc.record({
        type: fc.constant("percentage" as const),
        basisPoints: fc.integer({ min: 0, max: BASIS_POINTS_PER_HUNDRED_PERCENT }),
      }),
      fc.record({
        type: fc.constant("fixed_amount" as const),
        amount: fc.integer({ min: 0, max: 500_000 }).map((amt) => createMoney(amt, currency)),
      }),
      fc.constant({ type: "free_shipping" as const }),
    ),
    { maxLength: 3 },
  );
}

const lineTaxArb: fc.Arbitrary<LineTax | undefined> = fc.oneof(
  fc.constant(undefined),
  fc.record({
    mode: fc.constant("added_at_checkout" as const),
    rateBasisPoints: fc.integer({ min: 0, max: 3_000 }),
  }),
  fc.record({
    mode: fc.constant("included_in_price" as const),
    rateBasisPoints: fc.integer({ min: 0, max: 3_000 }),
  }),
);

function lineRefundInputArb(
  currency: CurrencyCode,
  forceEqualPrices = false,
): fc.Arbitrary<LineRefundInput> {
  return fc
    .record({
      charged: fc.integer({ min: 0, max: 500_000 }),
      intended: fc.integer({ min: 0, max: 500_000 }),
      quantity: fc.integer({ min: 0, max: 25 }),
      rawRemoved: fc.integer({ min: 0, max: 25 }),
      rawRefunded: fc.integer({ min: 0, max: 25 }),
      discounts: lineDiscountsArb(currency),
      tax: lineTaxArb,
      earlierLineAmt: fc.option(fc.integer({ min: 0, max: 500_000 }), { nil: undefined }),
      earlierUnallocatedAmt: fc.option(fc.integer({ min: 0, max: 500_000 }), { nil: undefined }),
      maxRefundableAmt: fc.option(fc.integer({ min: 0, max: 1_000_000 }), { nil: undefined }),
    })
    .map((raw): LineRefundInput => {
      const removedQuantity = Math.min(raw.rawRemoved, raw.quantity);
      const refundedQuantity = Math.min(raw.rawRefunded, raw.quantity - removedQuantity);
      const intendedAmount = forceEqualPrices ? raw.charged : raw.intended;

      return {
        unitPriceCharged: createMoney(raw.charged, currency),
        intendedUnitPrice: createMoney(intendedAmount, currency),
        quantity: raw.quantity,
        removedQuantity,
        refundedQuantity,
        discounts: raw.discounts,
        ...(raw.tax !== undefined ? { tax: raw.tax } : {}),
        ...(raw.earlierLineAmt !== undefined
          ? { earlierLineRefundAmount: createMoney(raw.earlierLineAmt, currency) }
          : {}),
        ...(raw.earlierUnallocatedAmt !== undefined
          ? { earlierUnallocatedRefundAmount: createMoney(raw.earlierUnallocatedAmt, currency) }
          : {}),
        ...(raw.maxRefundableAmt !== undefined
          ? { maxRefundable: createMoney(raw.maxRefundableAmt, currency) }
          : {}),
      };
    });
}

function mixedPriceChangesArb(variantId: string): fc.Arbitrary<readonly PriceChange[]> {
  return fc
    .uniqueArray(
      fc.record({
        latestOffsetMs: fc.integer({ min: 1, max: 100_000 }),
        uncertaintyWidthMs: fc.integer({ min: 0, max: 15_000 }),
        amount: fc.constantFrom(8_000, 10_000, 11_000, 12_500, 15_000),
      }),
      { selector: (entry) => entry.latestOffsetMs, maxLength: 14 },
    )
    .map((entries): readonly PriceChange[] =>
      entries.map((entry, idx) => {
        const latestMs = T_BASE + entry.latestOffsetMs;
        const id = `chg_${String(idx)}`;
        if (entry.uncertaintyWidthMs === 0) {
          return {
            id,
            variantId,
            newPrice: createMoney(entry.amount, "USD"),
            changedAtMs: latestMs,
          };
        }
        return {
          id,
          variantId,
          newPrice: createMoney(entry.amount, "USD"),
          earliestChangedAtMs: latestMs - entry.uncertaintyWidthMs,
          latestChangedAtMs: latestMs,
        };
      }),
    );
}

describe("Core engine invariants (1,000+ cases per rule)", () => {
  it("Rule 1: the amount owed is never negative (line and multi-line orders)", async () => {
    const scenarioArb = currencyArb.chain((currency) =>
      fc.record({
        currency: fc.constant(currency),
        lines: fc.array(lineRefundInputArb(currency), { minLength: 1, maxLength: 5 }),
        unallocatedAmt: fc.option(fc.integer({ min: 0, max: 500_000 }), { nil: undefined }),
        maxRefundableAmt: fc.option(fc.integer({ min: 0, max: 1_000_000 }), { nil: undefined }),
      }),
    );

    await fc.assert(
      fc.property(scenarioArb, ({ currency, lines, unallocatedAmt, maxRefundableAmt }) => {
        const orderResult = calculateOrderRefund({
          currency,
          lines,
          ...(unallocatedAmt !== undefined
            ? { unallocatedRefundAmount: createMoney(unallocatedAmt, currency) }
            : {}),
          ...(maxRefundableAmt !== undefined
            ? { maxRefundable: createMoney(maxRefundableAmt, currency) }
            : {}),
        });

        expect(orderResult.owedToCustomer.amount).toBeGreaterThanOrEqual(0);
        expect(orderResult.totalMerchantLoss.amount).toBeGreaterThanOrEqual(0);
        expect(orderResult.unallocatedRefundReduction.amount).toBeGreaterThanOrEqual(0);

        for (const lineResult of orderResult.lineResults) {
          expect(lineResult.owedToCustomer.amount).toBeGreaterThanOrEqual(0);
          expect(lineResult.merchantLoss.amount).toBeGreaterThanOrEqual(0);
          expect(lineResult.discountReduction.amount).toBeGreaterThanOrEqual(0);
          expect(lineResult.taxAddition.amount).toBeGreaterThanOrEqual(0);
          expect(lineResult.earlierRefundReduction.amount).toBeGreaterThanOrEqual(0);
        }
      }),
      { numRuns: MIN_CASES_PER_RULE },
    );
  });

  it("Rule 2: the amount owed never exceeds what can still be refunded", async () => {
    const scenarioArb = currencyArb.chain((currency) =>
      fc.record({
        currency: fc.constant(currency),
        lines: fc.array(lineRefundInputArb(currency), { minLength: 1, maxLength: 5 }),
        unallocatedAmt: fc.option(fc.integer({ min: 0, max: 500_000 }), { nil: undefined }),
        orderMaxRefundableAmt: fc.integer({ min: 0, max: 1_000_000 }),
      }),
    );

    await fc.assert(
      fc.property(scenarioArb, ({ currency, lines, unallocatedAmt, orderMaxRefundableAmt }) => {
        const orderMaxRefundable = createMoney(orderMaxRefundableAmt, currency);
        const orderResult = calculateOrderRefund({
          currency,
          lines,
          ...(unallocatedAmt !== undefined
            ? { unallocatedRefundAmount: createMoney(unallocatedAmt, currency) }
            : {}),
          maxRefundable: orderMaxRefundable,
        });

        // Explicit order-level ceiling must always hold.
        expect(orderResult.owedToCustomer.amount).toBeLessThanOrEqual(orderMaxRefundable.amount);

        // Line-level ceiling AND natural paid-amount ceiling (never refund more than customer paid).
        for (let i = 0; i < lines.length; i += 1) {
          const lineInput = lines[i];
          const lineResult = orderResult.lineResults[i];
          if (lineInput === undefined || lineResult === undefined) {
            throw new Error("Expected matching line input and result");
          }

          if (lineInput.maxRefundable !== undefined) {
            expect(lineResult.owedToCustomer.amount).toBeLessThanOrEqual(
              lineInput.maxRefundable.amount,
            );
          }

          // Independently compute what the customer paid on the active units at the charged price.
          const paidAtCharged = calculateLineRefund({
            ...lineInput,
            intendedUnitPrice: createMoney(0, currency),
            earlierLineRefundAmount: createMoney(0, currency),
            earlierUnallocatedRefundAmount: createMoney(0, currency),
          }).owedToCustomer.amount;
          expect(lineResult.owedToCustomer.amount).toBeLessThanOrEqual(paidAtCharged);
        }
      }),
      { numRuns: MIN_CASES_PER_RULE },
    );
  });

  it("Rule 3: the order in which changes arrive does not affect price history, windows, matching, or suggestions", async () => {
    const snapshot: PriceSnapshot = {
      variantId: "var_1",
      price: createMoney(10_000, "USD"),
      capturedAtMs: T_BASE,
    };

    const observedChangesArb = fc
      .array(
        fc.record({
          variantIdx: fc.integer({ min: 0, max: 8 }),
          oldAmt: fc.integer({ min: 100, max: 50_000 }),
          newAmt: fc.integer({ min: 100, max: 50_000 }),
          offsetMs: fc.integer({ min: 0, max: 120_000 }),
        }),
        { maxLength: 16 },
      )
      .map((entries): readonly ObservedPriceChange[] =>
        entries.map((entry, idx) => ({
          id: `obs_${String(idx)}`,
          variantId: `var_${String(entry.variantIdx)}`,
          previousPrice: createMoney(entry.oldAmt, "USD"),
          newPrice: createMoney(entry.newAmt, "USD"),
          changedAtMs: T_BASE + entry.offsetMs,
        })),
      );

    await fc.assert(
      fc.property(
        mixedPriceChangesArb("var_1"),
        observedChangesArb,
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 1, max: 997 }),
        fc.array(fc.integer({ min: -5_000, max: 120_000 }), { maxLength: 10 }),
        (changes, observed, gracePeriodMs, shuffleSeed, orderOffsets) => {
          const getLatest = (c: PriceChange) => c.changedAtMs ?? c.latestChangedAtMs;
          const permutedChanges = [...changes, ...changes.slice(0, 4)].sort((a, b) => {
            const keyA = ((getLatest(a) % 100_003) * shuffleSeed + a.newPrice.amount) % 10_007;
            const keyB = ((getLatest(b) % 100_003) * shuffleSeed + b.newPrice.amount) % 10_007;
            return keyA - keyB;
          });

          const intervalsA = buildPriceHistory(snapshot, changes);
          const intervalsB = buildPriceHistory(snapshot, permutedChanges);
          expect(intervalsB).toEqual(intervalsA);

          const intendedPrice = createMoney(10_000, "USD");
          const windowsA = calculateExposureWindows(intervalsA, { intendedPrice, gracePeriodMs });
          const windowsB = calculateExposureWindows(intervalsB, { intendedPrice, gracePeriodMs });
          expect(windowsB).toEqual(windowsA);

          const orderLines: readonly OrderLineInput[] = orderOffsets.map((offset, idx) => ({
            orderId: `ord_${String(idx)}`,
            orderLineId: `line_${String(idx)}`,
            variantId: "var_1",
            placedAtMs: T_BASE + offset,
            unitPriceCharged: createMoney(11_000, "USD"),
          }));
          expect(matchOrderLines(orderLines, windowsB)).toEqual(
            matchOrderLines(orderLines, windowsA),
          );

          const permutedObserved = [...observed, ...observed.slice(0, 4)].sort((a, b) => {
            const keyA = ((a.changedAtMs % 100_003) * shuffleSeed + a.newPrice.amount) % 10_007;
            const keyB = ((b.changedAtMs % 100_003) * shuffleSeed + b.newPrice.amount) % 10_007;
            return keyA - keyB;
          });
          const settings = {
            bulkVariantThreshold: 4,
            bulkWindowMs: 60_000,
            largePriceMoveBasisPoints: 3_000,
          };
          expect(suggestIncidents(permutedObserved, settings)).toEqual(
            suggestIncidents(observed, settings),
          );
        },
      ),
      { numRuns: MIN_CASES_PER_RULE },
    );
  });

  it("Rule 4: if the charged price equals the intended price, nothing is owed", async () => {
    const equalOrderArb = currencyArb.chain((currency) =>
      fc.record({
        currency: fc.constant(currency),
        lines: fc.array(lineRefundInputArb(currency, true), { minLength: 1, maxLength: 5 }),
        unallocatedAmt: fc.option(fc.integer({ min: 0, max: 500_000 }), { nil: undefined }),
        maxRefundableAmt: fc.option(fc.integer({ min: 0, max: 1_000_000 }), { nil: undefined }),
      }),
    );

    await fc.assert(
      fc.property(equalOrderArb, ({ currency, lines, unallocatedAmt, maxRefundableAmt }) => {
        const orderResult = calculateOrderRefund({
          currency,
          lines,
          ...(unallocatedAmt !== undefined
            ? { unallocatedRefundAmount: createMoney(unallocatedAmt, currency) }
            : {}),
          ...(maxRefundableAmt !== undefined
            ? { maxRefundable: createMoney(maxRefundableAmt, currency) }
            : {}),
        });

        expect(orderResult.owedToCustomer.amount).toBe(0);
        expect(orderResult.totalMerchantLoss.amount).toBe(0);
        expect(orderResult.needsReview).toBe(false);

        for (const lineResult of orderResult.lineResults) {
          expect(lineResult.kind).toBe("none");
          expect(lineResult.owedToCustomer.amount).toBe(0);
          expect(lineResult.merchantLoss.amount).toBe(0);
          expect(lineResult.taxAddition.amount).toBe(0);
          expect(lineResult.needsReview).toBe(false);
        }
      }),
      { numRuns: MIN_CASES_PER_RULE },
    );
  });

  it("Rule 5: every confirmed order was placed while the wrong price was certainly live", async () => {
    const snapshot: PriceSnapshot = {
      variantId: "var_1",
      price: createMoney(10_000, "USD"),
      capturedAtMs: T_BASE,
    };
    const intendedPrice = createMoney(10_000, "USD");

    const linesArb = fc.array(
      fc.record({
        offsetMs: fc.integer({ min: -10_000, max: 130_000 }),
        amount: fc.constantFrom(8_000, 10_000, 11_000, 12_500, 15_000),
        variantId: fc.constantFrom("var_1", "var_other"),
        currency: fc.constantFrom("USD", "EUR"),
      }),
      { maxLength: 15 },
    );

    await fc.assert(
      fc.property(
        mixedPriceChangesArb("var_1"),
        fc.integer({ min: 0, max: 20_000 }),
        linesArb,
        (changes, gracePeriodMs, rawLines) => {
          const intervals = buildPriceHistory(snapshot, changes);
          const windows = calculateExposureWindows(intervals, {
            intendedPrice,
            gracePeriodMs,
          });

          const lines: readonly OrderLineInput[] = rawLines.map((raw, idx) => ({
            orderId: `ord_${String(idx)}`,
            orderLineId: `line_${String(idx)}`,
            variantId: raw.variantId,
            placedAtMs: T_BASE + raw.offsetMs,
            unitPriceCharged: createMoney(raw.amount, raw.currency),
          }));

          const results = matchOrderLines(lines, windows);

          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i];
            const result = results[i];
            if (line === undefined || result === undefined) {
              throw new Error("Expected matching line and result");
            }

            if (result.confidence === "confirmed") {
              // Independently verify directly against price history that one unique wrong price
              // was certainly live at the exact millisecond this order was placed.
              const certainlyLive = getPriceIntervalAt(intervals, line.placedAtMs);
              expect(certainlyLive).toBeDefined();
              if (certainlyLive !== undefined) {
                expect(getIntervalCertaintyAt(certainlyLive, line.placedAtMs)).toBe("certain");
                expect(isEqualMoney(certainlyLive.price, line.unitPriceCharged)).toBe(true);
                expect(isEqualMoney(certainlyLive.price, intendedPrice)).toBe(false);
                expect(certainlyLive.variantId).toBe(line.variantId);
              }
              expect(result.evidence?.windowPosition).toBe("certain");
            }
          }
        },
      ),
      { numRuns: MIN_CASES_PER_RULE },
    );
  });

  it("Rounding accuracy: single-line discount + checkout tax stays exact to the smallest currency unit", async () => {
    await fc.assert(
      fc.property(
        currencyArb,
        fc.integer({ min: 0, max: 500_000 }),
        fc.integer({ min: 0, max: 500_000 }),
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 3_000 }),
        (currency, intended, extra, quantity, discountBps, taxBps) => {
          const charged = intended + extra;
          const result = calculateLineRefund({
            unitPriceCharged: createMoney(charged, currency),
            intendedUnitPrice: createMoney(intended, currency),
            quantity,
            discounts: [{ type: "percentage", basisPoints: discountBps }],
            tax: { mode: "added_at_checkout", rateBasisPoints: taxBps },
          });

          // Exact rational numerator / denominator over 10_000^2, rounded once half-up.
          const exactNumerator =
            BigInt(extra) *
            BigInt(quantity) *
            BigInt(BASIS_POINTS_PER_HUNDRED_PERCENT - discountBps) *
            BigInt(BASIS_POINTS_PER_HUNDRED_PERCENT + taxBps);
          const exactDenominator =
            BigInt(BASIS_POINTS_PER_HUNDRED_PERCENT) * BigInt(BASIS_POINTS_PER_HUNDRED_PERCENT);
          const expected = Number(divideRoundHalfUp(exactNumerator, exactDenominator));

          expect(result.owedToCustomer.amount).toBe(expected);
        },
      ),
      { numRuns: MIN_CASES_PER_RULE },
    );
  });
});
