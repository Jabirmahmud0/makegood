import { type SimulatedCatalog, type SimulatedMoney, type SimulatedVariant } from "./catalog.js";
import { createSeededRandom, type RandomSeed, type SeededRandom } from "./random.js";

export type SimulatedTaxMode = "added_at_checkout" | "included_in_price";

export interface SimulatedPercentageDiscount {
  readonly type: "percentage";
  readonly basisPoints: number;
}

export interface SimulatedFixedDiscount {
  readonly type: "fixed_amount";
  readonly amount: SimulatedMoney;
}

export interface SimulatedFreeShippingDiscount {
  readonly type: "free_shipping";
}

export type SimulatedDiscount =
  SimulatedPercentageDiscount | SimulatedFixedDiscount | SimulatedFreeShippingDiscount;

export interface SimulatedTax {
  readonly mode: SimulatedTaxMode;
  readonly rateBasisPoints: number;
}

export interface SimulatedOrderLine {
  readonly orderId: string;
  readonly orderLineId: string;
  readonly variantId: string;
  readonly sku: string;
  readonly quantity: number;
  readonly removedQuantity: number;
  readonly refundedQuantity: number;
  /** Unit price charged before discounts, in the smallest currency unit. */
  readonly unitPriceCharged: SimulatedMoney;
  readonly discounts: readonly SimulatedDiscount[];
  readonly tax: SimulatedTax;
  readonly earlierLineRefundAmount: SimulatedMoney;
  readonly lineSubtotal: SimulatedMoney;
  readonly lineDiscountAmount: SimulatedMoney;
  readonly lineTaxAmount: SimulatedMoney;
  readonly lineTotalPaid: SimulatedMoney;
}

export interface SimulatedOrder {
  readonly orderId: string;
  readonly currency: string;
  /** UTC epoch milliseconds when the customer started checkout (<= placedAtMs). */
  readonly checkoutStartedAtMs: number;
  /** UTC epoch milliseconds when the order was placed, in [startMs, endMs). */
  readonly placedAtMs: number;
  readonly lines: readonly SimulatedOrderLine[];
  readonly unallocatedRefundAmount: SimulatedMoney;
  readonly totalPaid: SimulatedMoney;
  readonly maxRefundable: SimulatedMoney;
}

export type UnitPriceResolver = (
  variant: SimulatedVariant,
  checkoutStartedAtMs: number,
  placedAtMs: number,
) => SimulatedMoney;

export interface OrderGeneratorOptions {
  readonly seed: RandomSeed;
  readonly catalog: SimulatedCatalog;
  /** Number of orders to generate. */
  readonly orderCount: number;
  /** Inclusive UTC start timestamp in milliseconds. */
  readonly startMs: number;
  /** Exclusive UTC end timestamp in milliseconds (must be > startMs). */
  readonly endMs: number;
  /** Minimum distinct line items per order (default 1). */
  readonly minItemsPerOrder?: number;
  /** Maximum distinct line items per order (default 4). */
  readonly maxItemsPerOrder?: number;
  /** Maximum quantity per line item (default 3). */
  readonly maxQuantityPerLine?: number;
  /** Tax mode across generated orders (default "added_at_checkout"). */
  readonly taxMode?: SimulatedTaxMode | "mixed";
  /** Candidate tax rates in basis points (e.g., 800 = 8%). */
  readonly taxRatesBasisPoints?: readonly number[];
  /** Probability (0..10_000 bps) that an order receives a percentage discount (default 2_500 = 25%). */
  readonly percentageDiscountChanceBps?: number;
  /** Probability (0..10_000 bps) that an order receives a fixed-amount discount (default 1_500 = 15%). */
  readonly fixedDiscountChanceBps?: number;
  /** Probability (0..10_000 bps) that an order receives free shipping (default 1_500 = 15%). */
  readonly freeShippingChanceBps?: number;
  /** Probability (0..10_000 bps) that an order has an earlier refund or removed item (default 800 = 8%). */
  readonly earlierRefundChanceBps?: number;
  /** Maximum checkout duration before order placement in ms (default 0). */
  readonly maxCheckoutLagMs?: number;
  /** Optional hook returning the live unit price for a variant at checkout time. */
  readonly resolveUnitPrice?: UnitPriceResolver;
}

const BPS_SCALE = 10_000n;
const PERCENTAGE_DISCOUNT_CHOICES = [500, 1_000, 1_500, 2_000, 2_500] as const;
const DEFAULT_ADDED_TAX_RATES = [0, 500, 725, 800, 825, 1_000] as const;
const DEFAULT_INCLUDED_TAX_RATES = [1_000, 2_000] as const;
const FIXED_DISCOUNT_AMOUNTS = [500, 1_000, 1_500, 2_000] as const;

function assertSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} (${String(value)}) must be a safe integer`);
  }
  return value;
}

function assertNonNegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} (${String(value)}) must be a non-negative safe integer`);
  }
  return value;
}

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} (${String(value)}) must be a positive safe integer`);
  }
  return value;
}

function assertChanceBps(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 10_000) {
    throw new RangeError(`${label} (${String(value)}) must be an integer between 0 and 10000`);
  }
  return value;
}

function roundHalfUpBigInt(numerator: bigint, denominator: bigint): number {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  const rounded = remainder * 2n >= denominator ? quotient + 1n : quotient;
  return Number(rounded);
}

function computeLineFinancials(
  unitPriceAmount: number,
  quantity: number,
  discounts: readonly SimulatedDiscount[],
  tax: SimulatedTax,
): {
  readonly subtotal: number;
  readonly discountAmount: number;
  readonly taxAmount: number;
  readonly totalPaid: number;
} {
  const subtotal = unitPriceAmount * quantity;
  let remainingNum = BigInt(subtotal);
  let remainingDen = 1n;
  let fixedTotal = 0n;

  for (const discount of discounts) {
    if (discount.type === "percentage") {
      remainingNum *= BPS_SCALE - BigInt(discount.basisPoints);
      remainingDen *= BPS_SCALE;
    } else if (discount.type === "fixed_amount") {
      fixedTotal += BigInt(discount.amount.amount);
    }
  }

  const fixedScaled = fixedTotal * remainingDen;
  const postDiscountNum = remainingNum > fixedScaled ? remainingNum - fixedScaled : 0n;
  const postDiscountAmount = roundHalfUpBigInt(postDiscountNum, remainingDen);
  const discountAmount = subtotal - postDiscountAmount;

  if (tax.mode === "included_in_price" || tax.rateBasisPoints === 0) {
    return {
      subtotal,
      discountAmount,
      taxAmount: 0,
      totalPaid: postDiscountAmount,
    };
  }

  const totalPaid = roundHalfUpBigInt(
    postDiscountNum * (BPS_SCALE + BigInt(tax.rateBasisPoints)),
    remainingDen * BPS_SCALE,
  );
  const taxAmount = Math.max(0, totalPaid - postDiscountAmount);

  return {
    subtotal,
    discountAmount,
    taxAmount,
    totalPaid,
  };
}

function chooseTax(
  rng: SeededRandom,
  taxModeOption: SimulatedTaxMode | "mixed",
  customRates: readonly number[] | undefined,
): SimulatedTax {
  const mode: SimulatedTaxMode =
    taxModeOption === "mixed"
      ? rng.chanceBps(5_000)
        ? "added_at_checkout"
        : "included_in_price"
      : taxModeOption;

  const candidateRates =
    customRates ??
    (mode === "added_at_checkout" ? DEFAULT_ADDED_TAX_RATES : DEFAULT_INCLUDED_TAX_RATES);

  return {
    mode,
    rateBasisPoints: rng.pick(candidateRates),
  };
}

/**
 * Generates realistic, repeatable e-commerce orders across [startMs, endMs)
 * with multiple items, percentage/fixed/free-shipping discounts, tax, and
 * occasional earlier refunds or removed items.
 */
export function generateOrders(options: OrderGeneratorOptions): readonly SimulatedOrder[] {
  const orderCount = assertNonNegativeInteger(options.orderCount, "options.orderCount");
  const startMs = assertSafeInteger(options.startMs, "options.startMs");
  const endMs = assertSafeInteger(options.endMs, "options.endMs");
  if (endMs <= startMs) {
    throw new RangeError(
      `options.endMs (${String(endMs)}) must be strictly greater than options.startMs (${String(startMs)})`,
    );
  }

  if (options.catalog.variants.length === 0) {
    throw new RangeError("options.catalog must contain at least one variant");
  }

  const minItems = assertPositiveInteger(options.minItemsPerOrder ?? 1, "options.minItemsPerOrder");
  const maxItems = assertPositiveInteger(options.maxItemsPerOrder ?? 4, "options.maxItemsPerOrder");
  if (maxItems < minItems) {
    throw new RangeError(
      `options.maxItemsPerOrder (${String(maxItems)}) must be >= options.minItemsPerOrder (${String(minItems)})`,
    );
  }
  const effectiveMaxItems = Math.min(maxItems, options.catalog.variants.length);
  const effectiveMinItems = Math.min(minItems, effectiveMaxItems);

  const maxQuantity = assertPositiveInteger(
    options.maxQuantityPerLine ?? 3,
    "options.maxQuantityPerLine",
  );
  const maxCheckoutLagMs = assertNonNegativeInteger(
    options.maxCheckoutLagMs ?? 0,
    "options.maxCheckoutLagMs",
  );

  const pctDiscountChance = assertChanceBps(
    options.percentageDiscountChanceBps ?? 2_500,
    "options.percentageDiscountChanceBps",
  );
  const fixedDiscountChance = assertChanceBps(
    options.fixedDiscountChanceBps ?? 1_500,
    "options.fixedDiscountChanceBps",
  );
  const freeShippingChance = assertChanceBps(
    options.freeShippingChanceBps ?? 1_500,
    "options.freeShippingChanceBps",
  );
  const earlierRefundChance = assertChanceBps(
    options.earlierRefundChanceBps ?? 800,
    "options.earlierRefundChanceBps",
  );

  if (options.taxRatesBasisPoints !== undefined) {
    if (options.taxRatesBasisPoints.length === 0) {
      throw new RangeError("options.taxRatesBasisPoints must not be empty");
    }
    for (const rate of options.taxRatesBasisPoints) {
      assertNonNegativeInteger(rate, "taxRatesBasisPoints element");
    }
  }

  if (orderCount === 0) {
    return [];
  }

  const currency = options.catalog.currency;
  const taxModeOption = options.taxMode ?? "added_at_checkout";
  const rng = createSeededRandom(options.seed).fork("orders");

  // Draw placement timestamps first and sort ascending so order IDs run chronologically.
  const placedTimestamps = Array.from({ length: orderCount }, () =>
    rng.nextInt(startMs, endMs - 1),
  ).sort((a, b) => a - b);

  const orders: SimulatedOrder[] = [];

  for (let i = 0; i < placedTimestamps.length; i += 1) {
    const placedAtMs = placedTimestamps[i];
    if (placedAtMs === undefined) {
      continue;
    }

    const checkoutLagMs = maxCheckoutLagMs > 0 ? rng.nextInt(0, maxCheckoutLagMs) : 0;
    const checkoutStartedAtMs = placedAtMs - checkoutLagMs;
    const orderId = `ord_${String(i + 1).padStart(5, "0")}`;

    const itemCount = rng.nextInt(effectiveMinItems, effectiveMaxItems);
    const chosenVariants = rng.sample(options.catalog.variants, itemCount);
    const orderTax = chooseTax(rng, taxModeOption, options.taxRatesBasisPoints);

    const orderPercentageBps = rng.chanceBps(pctDiscountChance)
      ? rng.pick(PERCENTAGE_DISCOUNT_CHOICES)
      : null;
    const fixedDiscountLineIndex = rng.chanceBps(fixedDiscountChance)
      ? rng.nextInt(0, chosenVariants.length - 1)
      : -1;
    const fixedDiscountAmount = fixedDiscountLineIndex >= 0 ? rng.pick(FIXED_DISCOUNT_AMOUNTS) : 0;
    const hasFreeShipping = rng.chanceBps(freeShippingChance);

    const hasEarlierAdjustment = rng.chanceBps(earlierRefundChance);
    // 0 = refunded unit, 1 = removed unit, 2 = partial line refund, 3 = unallocated order refund
    const adjustmentKind = hasEarlierAdjustment ? rng.nextInt(0, 3) : -1;
    const adjustmentLineIndex = hasEarlierAdjustment
      ? rng.nextInt(0, chosenVariants.length - 1)
      : -1;

    const lines: SimulatedOrderLine[] = [];
    let orderTotalPaidAmount = 0;
    let totalAlreadyRefundedAmount = 0;

    for (let lineIdx = 0; lineIdx < chosenVariants.length; lineIdx += 1) {
      const variant = chosenVariants[lineIdx];
      if (variant === undefined) {
        continue;
      }

      const unitPrice = options.resolveUnitPrice
        ? options.resolveUnitPrice(variant, checkoutStartedAtMs, placedAtMs)
        : variant.price;

      if (!Number.isSafeInteger(unitPrice.amount) || unitPrice.amount < 0) {
        throw new RangeError(
          `Resolved unit price (${String(unitPrice.amount)}) must be a non-negative safe integer`,
        );
      }
      if (unitPrice.currency !== currency) {
        throw new RangeError(
          `Resolved unit price currency "${unitPrice.currency}" does not match catalog currency "${currency}"`,
        );
      }

      const quantity = rng.nextInt(1, maxQuantity);
      const discounts: SimulatedDiscount[] = [];
      if (orderPercentageBps !== null) {
        discounts.push({ type: "percentage", basisPoints: orderPercentageBps });
      }
      if (lineIdx === fixedDiscountLineIndex) {
        discounts.push({
          type: "fixed_amount",
          amount: { amount: fixedDiscountAmount, currency },
        });
      }
      if (hasFreeShipping) {
        discounts.push({ type: "free_shipping" });
      }

      const financials = computeLineFinancials(unitPrice.amount, quantity, discounts, orderTax);
      orderTotalPaidAmount += financials.totalPaid;

      let removedQuantity = 0;
      let refundedQuantity = 0;
      let earlierLineRefund = 0;

      if (lineIdx === adjustmentLineIndex) {
        if (adjustmentKind === 0) {
          refundedQuantity = rng.nextInt(1, quantity);
          totalAlreadyRefundedAmount += roundHalfUpBigInt(
            BigInt(financials.totalPaid) * BigInt(refundedQuantity),
            BigInt(quantity),
          );
        } else if (adjustmentKind === 1) {
          removedQuantity = rng.nextInt(1, quantity);
          totalAlreadyRefundedAmount += roundHalfUpBigInt(
            BigInt(financials.totalPaid) * BigInt(removedQuantity),
            BigInt(quantity),
          );
        } else if (adjustmentKind === 2 && financials.totalPaid >= 200) {
          const cap = Math.min(
            financials.totalPaid,
            Math.max(100, Math.floor(financials.totalPaid / 4)),
          );
          earlierLineRefund = rng.nextInt(100, cap);
          totalAlreadyRefundedAmount += earlierLineRefund;
        }
      }

      lines.push({
        orderId,
        orderLineId: `${orderId}_line_${String(lineIdx + 1)}`,
        variantId: variant.variantId,
        sku: variant.sku,
        quantity,
        removedQuantity,
        refundedQuantity,
        unitPriceCharged: unitPrice,
        discounts,
        tax: orderTax,
        earlierLineRefundAmount: { amount: earlierLineRefund, currency },
        lineSubtotal: { amount: financials.subtotal, currency },
        lineDiscountAmount: { amount: financials.discountAmount, currency },
        lineTaxAmount: { amount: financials.taxAmount, currency },
        lineTotalPaid: { amount: financials.totalPaid, currency },
      });
    }

    let unallocatedRefund = 0;
    if (adjustmentKind === 3 && orderTotalPaidAmount >= 500) {
      const cap = Math.min(
        orderTotalPaidAmount,
        Math.max(200, Math.floor(orderTotalPaidAmount / 5)),
      );
      unallocatedRefund = rng.nextInt(200, cap);
      totalAlreadyRefundedAmount += unallocatedRefund;
    }

    const maxRefundableAmount = Math.max(0, orderTotalPaidAmount - totalAlreadyRefundedAmount);

    orders.push({
      orderId,
      currency,
      checkoutStartedAtMs,
      placedAtMs,
      lines,
      unallocatedRefundAmount: { amount: unallocatedRefund, currency },
      totalPaid: { amount: orderTotalPaidAmount, currency },
      maxRefundable: { amount: maxRefundableAmount, currency },
    });
  }

  return orders;
}
