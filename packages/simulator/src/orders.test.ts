import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { generateCatalog } from "./catalog.js";
import { generateOrders } from "./orders.js";

const HOUR_MS = 60 * 60 * 1_000;
const T_12_00 = Date.UTC(2026, 11, 30, 12, 0, 0);
const T_14_00 = Date.UTC(2026, 11, 30, 14, 0, 0);
const T_18_00 = Date.UTC(2026, 11, 30, 18, 0, 0);

describe("Repeatable order generator", () => {
  it("produces the exact same orders for the same seed and diverges for different seeds", () => {
    const catalog = generateCatalog({ seed: "shop-alpha", productCount: 25 });

    const runA = generateOrders({
      seed: "orders-seed-1",
      catalog,
      orderCount: 80,
      startMs: T_12_00,
      endMs: T_18_00,
    });
    const runB = generateOrders({
      seed: "orders-seed-1",
      catalog,
      orderCount: 80,
      startMs: T_12_00,
      endMs: T_18_00,
    });
    const runOther = generateOrders({
      seed: "orders-seed-2",
      catalog,
      orderCount: 80,
      startMs: T_12_00,
      endMs: T_18_00,
    });

    expect(runB).toEqual(runA);
    expect(runOther).not.toEqual(runA);
    expect(runA).toHaveLength(80);
  });

  it("generates realistic multi-item orders with percentage/fixed/free-shipping discounts, tax, and earlier refunds", () => {
    const catalog = generateCatalog({ seed: "realistic-store", productCount: 30 });
    const orders = generateOrders({
      seed: "realistic-orders",
      catalog,
      orderCount: 200,
      startMs: T_12_00,
      endMs: T_18_00,
      taxMode: "mixed",
      maxCheckoutLagMs: 10 * 60 * 1_000,
    });

    const hasMultiItem = orders.some((o) => o.lines.length > 1);
    const hasPercentageDiscount = orders.some((o) =>
      o.lines.some((l) => l.discounts.some((d) => d.type === "percentage")),
    );
    const hasFixedDiscount = orders.some((o) =>
      o.lines.some((l) => l.discounts.some((d) => d.type === "fixed_amount")),
    );
    const hasFreeShipping = orders.some((o) =>
      o.lines.some((l) => l.discounts.some((d) => d.type === "free_shipping")),
    );
    const hasAddedTax = orders.some((o) =>
      o.lines.some((l) => l.tax.mode === "added_at_checkout" && l.lineTaxAmount.amount > 0),
    );
    const hasIncludedTax = orders.some((o) =>
      o.lines.some((l) => l.tax.mode === "included_in_price" && l.lineTaxAmount.amount === 0),
    );
    const hasEarlierAdjustment = orders.some(
      (o) =>
        o.unallocatedRefundAmount.amount > 0 ||
        o.lines.some(
          (l) =>
            l.removedQuantity > 0 || l.refundedQuantity > 0 || l.earlierLineRefundAmount.amount > 0,
        ),
    );

    expect(hasMultiItem).toBe(true);
    expect(hasPercentageDiscount).toBe(true);
    expect(hasFixedDiscount).toBe(true);
    expect(hasFreeShipping).toBe(true);
    expect(hasAddedTax).toBe(true);
    expect(hasIncludedTax).toBe(true);
    expect(hasEarlierAdjustment).toBe(true);

    // Orders are chronologically sorted and contain no PII fields.
    for (let i = 0; i < orders.length; i += 1) {
      const order = orders[i];
      if (order === undefined) {
        continue;
      }
      expect(order.placedAtMs).toBeGreaterThanOrEqual(T_12_00);
      expect(order.placedAtMs).toBeLessThan(T_18_00);
      expect(order.checkoutStartedAtMs).toBeLessThanOrEqual(order.placedAtMs);
      expect("customerName" in order).toBe(false);
      expect("customerEmail" in order).toBe(false);

      const prev = orders[i - 1];
      if (prev !== undefined) {
        expect(order.placedAtMs).toBeGreaterThanOrEqual(prev.placedAtMs);
      }
    }
  });

  it("uses resolveUnitPrice at checkout time so scenarios can inject live price mistakes", () => {
    const catalog = generateCatalog({ seed: "price-hook", productCount: 5 });
    const orders = generateOrders({
      seed: "hook-orders",
      catalog,
      orderCount: 40,
      startMs: T_12_00,
      endMs: T_18_00,
      maxCheckoutLagMs: 15 * 60 * 1_000,
      resolveUnitPrice: (variant, checkoutStartedAtMs) => {
        // Price bumped by +$10.00 starting at 14:00 UTC.
        const amount =
          checkoutStartedAtMs >= T_14_00 ? variant.price.amount + 1_000 : variant.price.amount;
        return { amount, currency: variant.price.currency };
      },
    });

    const priceByVariant = new Map(catalog.variants.map((v) => [v.variantId, v.price.amount]));
    for (const order of orders) {
      for (const line of order.lines) {
        const base = priceByVariant.get(line.variantId);
        if (base === undefined) {
          throw new Error("Expected catalog variant");
        }
        const expected = order.checkoutStartedAtMs >= T_14_00 ? base + 1_000 : base;
        expect(line.unitPriceCharged.amount).toBe(expected);
      }
    }
  });

  it("returns an empty list when orderCount is 0 and validates invalid options", () => {
    const catalog = generateCatalog({ seed: "val-store", productCount: 3 });

    expect(
      generateOrders({
        seed: 1,
        catalog,
        orderCount: 0,
        startMs: T_12_00,
        endMs: T_14_00,
      }),
    ).toEqual([]);

    expect(() =>
      generateOrders({ seed: 1, catalog, orderCount: -1, startMs: T_12_00, endMs: T_14_00 }),
    ).toThrow(RangeError);
    expect(() =>
      generateOrders({ seed: 1, catalog, orderCount: 5, startMs: T_14_00, endMs: T_14_00 }),
    ).toThrow(RangeError);
    expect(() =>
      generateOrders({
        seed: 1,
        catalog,
        orderCount: 5,
        startMs: T_12_00,
        endMs: T_14_00,
        minItemsPerOrder: 3,
        maxItemsPerOrder: 2,
      }),
    ).toThrow(RangeError);
    expect(() =>
      generateOrders({
        seed: 1,
        catalog,
        orderCount: 5,
        startMs: T_12_00,
        endMs: T_14_00,
        percentageDiscountChanceBps: 10_001,
      }),
    ).toThrow(RangeError);
    expect(() =>
      generateOrders({
        seed: 1,
        catalog,
        orderCount: 5,
        startMs: T_12_00,
        endMs: T_14_00,
        resolveUnitPrice: (v) => ({ amount: v.price.amount, currency: "EUR" }),
      }),
    ).toThrow(RangeError);
  });

  describe("properties", () => {
    it("always produces repeatable, integer-consistent orders inside [startMs, endMs)", async () => {
      await fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 100_000 }),
          fc.constantFrom("USD", "EUR", "JPY"),
          fc.integer({ min: 1, max: 25 }),
          fc.constantFrom(
            "added_at_checkout" as const,
            "included_in_price" as const,
            "mixed" as const,
          ),
          (seed, currency, orderCount, taxMode) => {
            const catalog = generateCatalog({ seed, productCount: 6, currency });
            const opts = {
              seed,
              catalog,
              orderCount,
              startMs: T_12_00,
              endMs: T_12_00 + 4 * HOUR_MS,
              taxMode,
            };

            const ordersA = generateOrders(opts);
            const ordersB = generateOrders(opts);
            expect(ordersB).toEqual(ordersA);
            expect(ordersA).toHaveLength(orderCount);

            const orderIds = new Set<string>();
            for (const order of ordersA) {
              orderIds.add(order.orderId);
              expect(order.currency).toBe(currency);
              expect(order.placedAtMs).toBeGreaterThanOrEqual(opts.startMs);
              expect(order.placedAtMs).toBeLessThan(opts.endMs);
              expect(Number.isSafeInteger(order.totalPaid.amount)).toBe(true);
              expect(Number.isSafeInteger(order.maxRefundable.amount)).toBe(true);
              expect(order.maxRefundable.amount).toBeGreaterThanOrEqual(0);
              expect(order.maxRefundable.amount).toBeLessThanOrEqual(order.totalPaid.amount);

              const variantIdsInOrder = new Set<string>();
              let sumLines = 0;
              for (const line of order.lines) {
                variantIdsInOrder.add(line.variantId);
                expect(line.removedQuantity + line.refundedQuantity).toBeLessThanOrEqual(
                  line.quantity,
                );
                expect(line.lineTotalPaid.amount).toBeGreaterThanOrEqual(0);
                expect(line.lineTotalPaid.amount).toBe(
                  line.lineSubtotal.amount -
                    line.lineDiscountAmount.amount +
                    line.lineTaxAmount.amount,
                );
                sumLines += line.lineTotalPaid.amount;
              }
              expect(variantIdsInOrder.size).toBe(order.lines.length);
              expect(order.totalPaid.amount).toBe(sumLines);
            }
            expect(orderIds.size).toBe(orderCount);
          },
        ),
      );
    });
  });
});
