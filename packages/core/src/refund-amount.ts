import {
  addMoney,
  createMoney,
  CurrencyMismatchError,
  minMoney,
  multiplyMoney,
  subtractMoney,
  zeroMoney,
  type CurrencyCode,
  type Money,
} from "./money.js";
import {
  BASIS_POINTS_PER_HUNDRED_PERCENT,
  createBasisPoints,
  divideRoundHalfUp,
  type BasisPoints,
} from "./percentage.js";

export type PriceMistakeKind = "overcharge" | "undercharge" | "none";

export interface PercentageDiscount {
  readonly type: "percentage";
  /** Percentage discount in basis points (0..10_000, where 1_000 = 10%, 10_000 = 100%). */
  readonly basisPoints: BasisPoints;
}

export interface FixedAmountDiscount {
  readonly type: "fixed_amount";
  /** Fixed-amount discount allocated to this line, in the line's currency. */
  readonly amount: Money;
}

export interface FreeShippingDiscount {
  readonly type: "free_shipping";
}

export type LineDiscount = PercentageDiscount | FixedAmountDiscount | FreeShippingDiscount;

export interface AddedAtCheckoutTax {
  readonly mode: "added_at_checkout";
  /** Checkout tax rate in basis points (e.g., 800 for 8%, 825 for 8.25%). */
  readonly rateBasisPoints: BasisPoints;
}

export interface IncludedInPriceTax {
  readonly mode: "included_in_price";
  /** Optional tax rate in basis points; informational only since tax is already in prices. */
  readonly rateBasisPoints?: BasisPoints;
}

export type LineTax = AddedAtCheckoutTax | IncludedInPriceTax;

export interface LineRefundInput {
  /** Unit price charged before discounts, in the smallest currency unit. */
  readonly unitPriceCharged: Money;
  /** Merchant-confirmed intended unit price, in the smallest currency unit. */
  readonly intendedUnitPrice: Money;
  /** Original non-negative whole-number item quantity ordered on the line. */
  readonly quantity: number;
  /** Units removed from the order (default 0). Reduces the refundable quantity. */
  readonly removedQuantity?: number;
  /** Units already refunded on this specific line (default 0). Reduces the refundable quantity. */
  readonly refundedQuantity?: number;
  /** Optional discounts applied to this order line. */
  readonly discounts?: readonly LineDiscount[];
  /** Optional tax rule for this order line (added at checkout or included in prices). */
  readonly tax?: LineTax;
  /** Partial dollar amount already refunded and explicitly tied to this line. */
  readonly earlierLineRefundAmount?: Money;
  /** Refund amount already issued that is not tied to a specific item (triggers review). */
  readonly earlierUnallocatedRefundAmount?: Money;
  /** Maximum amount that can still be refunded for this line. */
  readonly maxRefundable?: Money;
}

export interface LineRefundResult {
  readonly kind: PriceMistakeKind;
  /** Remaining active units after subtracting removed and already-refunded units. */
  readonly effectiveQuantity: number;
  /** Signed per-unit difference before discounts and tax: unitPriceCharged - intendedUnitPrice. */
  readonly unitDifference: Money;
  /** Share of a gross overcharge already covered by discounts (0 for undercharges). */
  readonly discountReduction: Money;
  /** Extra tax refunded on an overcharge when tax was added at checkout (0 otherwise). */
  readonly taxAddition: Money;
  /** Amount subtracted due to earlier line-level or unallocated refunds. */
  readonly earlierRefundReduction: Money;
  /** Non-negative amount owed to the customer (never negative, never exceeds maxRefundable). */
  readonly owedToCustomer: Money;
  /** Non-negative pre-tax merchant revenue loss on undercharges (always 0 for overcharges). */
  readonly merchantLoss: Money;
  /** True when a person must review the calculation (e.g., refund not tied to an item). */
  readonly needsReview: boolean;
  readonly reviewReasons: readonly string[];
  /** True when owedToCustomer was reduced by the maxRefundable cap. */
  readonly wasCappedByMaxRefundable: boolean;
}

export interface OrderRefundInput {
  readonly currency: CurrencyCode;
  readonly lines: readonly LineRefundInput[];
  /** Refund already issued on the order that is not tied to a specific item (triggers review). */
  readonly unallocatedRefundAmount?: Money;
  /** Maximum amount that can still be refunded across the whole order. */
  readonly maxRefundable?: Money;
}

export interface OrderRefundResult {
  readonly lineResults: readonly LineRefundResult[];
  readonly totalOwedBeforeOrderAdjustments: Money;
  readonly unallocatedRefundReduction: Money;
  readonly owedToCustomer: Money;
  readonly totalMerchantLoss: Money;
  readonly needsReview: boolean;
  readonly reviewReasons: readonly string[];
  readonly wasCappedByMaxRefundable: boolean;
}

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const HUNDRED_PERCENT_BIGINT = BigInt(BASIS_POINTS_PER_HUNDRED_PERCENT);

function assertNonNegativePrice(price: Money, label: string): Money {
  const valid = createMoney(price.amount, price.currency);
  if (valid.amount < 0) {
    throw new RangeError(`${label} (${String(valid.amount)}) cannot be negative`);
  }
  return valid;
}

function assertNonNegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} (${String(value)}) must be a non-negative safe integer`);
  }
  return value === 0 ? 0 : value;
}

function assertOptionalMoney(
  money: Money | undefined,
  expectedCurrency: CurrencyCode,
  label: string,
): Money | undefined {
  if (money === undefined) {
    return undefined;
  }
  const valid = assertNonNegativePrice(money, label);
  if (valid.currency !== expectedCurrency) {
    throw new CurrencyMismatchError(expectedCurrency, valid.currency);
  }
  return valid;
}

function toSafeNumber(value: bigint, label: string): number {
  if (value < MIN_SAFE_BIGINT || value > MAX_SAFE_BIGINT) {
    throw new RangeError(`${label} (${String(value)}) exceeds safe integer bounds`);
  }
  return Number(value);
}

interface DiscountSummary {
  /** Exact numerator of remaining proportion after percentage discounts. */
  readonly remainingNumerator: bigint;
  /** Exact denominator of remaining proportion after percentage discounts. */
  readonly remainingDenominator: bigint;
  /** Sum of fixed-amount discounts in smallest currency unit. */
  readonly fixedDiscountTotal: bigint;
}

function summarizeDiscounts(
  discounts: readonly LineDiscount[],
  currency: CurrencyCode,
): DiscountSummary {
  let remainingNumerator = 1n;
  let remainingDenominator = 1n;
  let fixedDiscountTotal = 0n;

  for (const discount of discounts) {
    if (discount.type === "free_shipping") {
      // Shipping discounts do not change item prices or item overcharges.
      continue;
    }

    if (discount.type === "percentage") {
      const bps = createBasisPoints(discount.basisPoints);
      if (bps > BASIS_POINTS_PER_HUNDRED_PERCENT) {
        throw new RangeError(
          `Percentage discount (${String(bps)} bps) cannot exceed ${String(BASIS_POINTS_PER_HUNDRED_PERCENT)} bps (100%)`,
        );
      }
      remainingNumerator *= HUNDRED_PERCENT_BIGINT - BigInt(bps);
      remainingDenominator *= HUNDRED_PERCENT_BIGINT;
      continue;
    }

    const amount = assertNonNegativePrice(discount.amount, "discount.amount");
    if (amount.currency !== currency) {
      throw new CurrencyMismatchError(currency, amount.currency);
    }
    fixedDiscountTotal += BigInt(amount.amount);
  }

  return { remainingNumerator, remainingDenominator, fixedDiscountTotal };
}

function extractAddedCheckoutTaxBps(tax: LineTax | undefined): BasisPoints {
  if (tax === undefined) {
    return 0;
  }
  if (tax.mode === "included_in_price") {
    if (tax.rateBasisPoints !== undefined) {
      createBasisPoints(tax.rateBasisPoints);
    }
    // Tax is already baked into both charged and intended prices, so do not add tax again.
    return 0;
  }
  return createBasisPoints(tax.rateBasisPoints);
}

/**
 * Calculates the amount owed to a customer (or merchant loss on an undercharge)
 * for a single order line, accounting for quantity, removed/refunded units,
 * discounts, tax, earlier refunds, and the maximum refundable amount.
 *
 * Rounding happens once per order line (half-up) using exact BigInt rationals.
 */
export function calculateLineRefund(input: LineRefundInput): LineRefundResult {
  const unitPriceCharged = assertNonNegativePrice(input.unitPriceCharged, "input.unitPriceCharged");
  const intendedUnitPrice = assertNonNegativePrice(
    input.intendedUnitPrice,
    "input.intendedUnitPrice",
  );

  const quantity = assertNonNegativeInteger(input.quantity, "input.quantity");
  const removedQuantity = assertNonNegativeInteger(
    input.removedQuantity ?? 0,
    "input.removedQuantity",
  );
  const refundedQuantity = assertNonNegativeInteger(
    input.refundedQuantity ?? 0,
    "input.refundedQuantity",
  );

  if (removedQuantity + refundedQuantity > quantity) {
    throw new RangeError(
      `removedQuantity (${String(removedQuantity)}) + refundedQuantity (${String(refundedQuantity)}) cannot exceed quantity (${String(quantity)})`,
    );
  }

  const currency = unitPriceCharged.currency;
  const unitDifference = subtractMoney(unitPriceCharged, intendedUnitPrice);
  const effectiveQuantity = quantity - removedQuantity - refundedQuantity;
  const zero = zeroMoney(currency);

  const earlierLineRefund = assertOptionalMoney(
    input.earlierLineRefundAmount,
    currency,
    "input.earlierLineRefundAmount",
  );
  const earlierUnallocatedRefund = assertOptionalMoney(
    input.earlierUnallocatedRefundAmount,
    currency,
    "input.earlierUnallocatedRefundAmount",
  );
  const maxRefundable = assertOptionalMoney(input.maxRefundable, currency, "input.maxRefundable");

  const { remainingNumerator, remainingDenominator, fixedDiscountTotal } = summarizeDiscounts(
    input.discounts ?? [],
    currency,
  );
  const addedTaxBps = extractAddedCheckoutTaxBps(input.tax);

  const grossDifference = multiplyMoney(unitDifference, effectiveQuantity);
  const chargedSubtotal = multiplyMoney(unitPriceCharged, effectiveQuantity);
  const intendedSubtotal = multiplyMoney(intendedUnitPrice, effectiveQuantity);

  // Compare what the customer actually paid after discounts against what they would have
  // paid at the intended price, keeping exact rationals until the single final rounding step.
  const chargedAfterPctNum = BigInt(chargedSubtotal.amount) * remainingNumerator;
  const intendedAfterPctNum = BigInt(intendedSubtotal.amount) * remainingNumerator;
  const fixedScaled = fixedDiscountTotal * remainingDenominator;

  const chargedNetNum = chargedAfterPctNum > fixedScaled ? chargedAfterPctNum - fixedScaled : 0n;
  const intendedNetNum = intendedAfterPctNum > fixedScaled ? intendedAfterPctNum - fixedScaled : 0n;
  const preTaxSignedDiffNum = chargedNetNum - intendedNetNum;

  if (preTaxSignedDiffNum > 0n) {
    const preTaxOvercharge = toSafeNumber(
      divideRoundHalfUp(preTaxSignedDiffNum, remainingDenominator),
      "preTaxOvercharge",
    );

    const owedBeforeEarlierRefunds =
      addedTaxBps > 0
        ? toSafeNumber(
            divideRoundHalfUp(
              preTaxSignedDiffNum * (HUNDRED_PERCENT_BIGINT + BigInt(addedTaxBps)),
              remainingDenominator * HUNDRED_PERCENT_BIGINT,
            ),
            "owedToCustomer",
          )
        : preTaxOvercharge;

    if (owedBeforeEarlierRefunds > 0) {
      const discountReduction = createMoney(
        Math.max(0, grossDifference.amount - preTaxOvercharge),
        currency,
      );
      const taxAddition = createMoney(owedBeforeEarlierRefunds - preTaxOvercharge, currency);

      const totalEarlierRefundAmount =
        (earlierLineRefund?.amount ?? 0) + (earlierUnallocatedRefund?.amount ?? 0);
      const actualEarlierReduction = Math.min(owedBeforeEarlierRefunds, totalEarlierRefundAmount);
      let finalOwed = createMoney(owedBeforeEarlierRefunds - actualEarlierReduction, currency);

      const reviewReasons: string[] = [];
      if (earlierUnallocatedRefund !== undefined && earlierUnallocatedRefund.amount > 0) {
        reviewReasons.push(
          `Earlier refund of ${String(earlierUnallocatedRefund.amount)} ${currency} is not tied to a specific item; manual review is required.`,
        );
      }

      let wasCappedByMaxRefundable = false;
      if (maxRefundable !== undefined && finalOwed.amount > maxRefundable.amount) {
        finalOwed = minMoney(finalOwed, maxRefundable);
        wasCappedByMaxRefundable = true;
      }

      return {
        kind: "overcharge",
        effectiveQuantity,
        unitDifference,
        discountReduction,
        taxAddition,
        earlierRefundReduction: createMoney(actualEarlierReduction, currency),
        owedToCustomer: finalOwed,
        merchantLoss: zero,
        needsReview: reviewReasons.length > 0,
        reviewReasons,
        wasCappedByMaxRefundable,
      };
    }

    return {
      kind: "none",
      effectiveQuantity,
      unitDifference,
      discountReduction: grossDifference.amount > 0 ? grossDifference : zero,
      taxAddition: zero,
      earlierRefundReduction: zero,
      owedToCustomer: zero,
      merchantLoss: zero,
      needsReview: false,
      reviewReasons: [],
      wasCappedByMaxRefundable: false,
    };
  }

  if (preTaxSignedDiffNum < 0n) {
    // Sales tax is remitted to tax authorities rather than kept as merchant revenue,
    // so merchant loss on an undercharge is measured pre-tax.
    const preTaxSignedDiff = toSafeNumber(
      divideRoundHalfUp(preTaxSignedDiffNum, remainingDenominator),
      "preTaxSignedDiff",
    );
    if (preTaxSignedDiff < 0) {
      return {
        kind: "undercharge",
        effectiveQuantity,
        unitDifference,
        discountReduction: zero,
        taxAddition: zero,
        earlierRefundReduction: zero,
        owedToCustomer: zero,
        merchantLoss: createMoney(-preTaxSignedDiff, currency),
        needsReview: false,
        reviewReasons: [],
        wasCappedByMaxRefundable: false,
      };
    }
  }

  return {
    kind: "none",
    effectiveQuantity,
    unitDifference,
    discountReduction: grossDifference.amount > 0 ? grossDifference : zero,
    taxAddition: zero,
    earlierRefundReduction: zero,
    owedToCustomer: zero,
    merchantLoss: zero,
    needsReview: false,
    reviewReasons: [],
    wasCappedByMaxRefundable: false,
  };
}

/**
 * Aggregates refund amounts across all affected lines of a single order,
 * subtracts any order-level refund not tied to an item (marking the order for review),
 * and caps the total at the order's remaining refundable amount.
 */
export function calculateOrderRefund(input: OrderRefundInput): OrderRefundResult {
  const zero = zeroMoney(input.currency);
  const unallocatedRefund = assertOptionalMoney(
    input.unallocatedRefundAmount,
    input.currency,
    "input.unallocatedRefundAmount",
  );
  const maxRefundable = assertOptionalMoney(
    input.maxRefundable,
    input.currency,
    "input.maxRefundable",
  );

  const lineResults: LineRefundResult[] = [];
  let totalOwedBeforeOrderAdjustments = zero;
  let totalMerchantLoss = zero;
  const reviewReasons: string[] = [];

  for (const line of input.lines) {
    if (line.unitPriceCharged.currency !== input.currency) {
      throw new CurrencyMismatchError(input.currency, line.unitPriceCharged.currency);
    }
    const lineResult = calculateLineRefund(line);
    lineResults.push(lineResult);
    totalOwedBeforeOrderAdjustments = addMoney(
      totalOwedBeforeOrderAdjustments,
      lineResult.owedToCustomer,
    );
    totalMerchantLoss = addMoney(totalMerchantLoss, lineResult.merchantLoss);
    for (const reason of lineResult.reviewReasons) {
      reviewReasons.push(reason);
    }
  }

  let owedToCustomer = totalOwedBeforeOrderAdjustments;
  let unallocatedRefundReduction = zero;

  if (
    totalOwedBeforeOrderAdjustments.amount > 0 &&
    unallocatedRefund !== undefined &&
    unallocatedRefund.amount > 0
  ) {
    const deducted = Math.min(totalOwedBeforeOrderAdjustments.amount, unallocatedRefund.amount);
    unallocatedRefundReduction = createMoney(deducted, input.currency);
    owedToCustomer = createMoney(totalOwedBeforeOrderAdjustments.amount - deducted, input.currency);
    reviewReasons.push(
      `Order includes an earlier refund of ${String(unallocatedRefund.amount)} ${input.currency} not tied to an item; manual review is required.`,
    );
  }

  let wasCappedByMaxRefundable = false;
  if (maxRefundable !== undefined && owedToCustomer.amount > maxRefundable.amount) {
    owedToCustomer = minMoney(owedToCustomer, maxRefundable);
    wasCappedByMaxRefundable = true;
  }

  return {
    lineResults,
    totalOwedBeforeOrderAdjustments,
    unallocatedRefundReduction,
    owedToCustomer,
    totalMerchantLoss,
    needsReview: reviewReasons.length > 0,
    reviewReasons,
    wasCappedByMaxRefundable,
  };
}
