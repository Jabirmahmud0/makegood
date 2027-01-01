import {
  createMoney,
  CurrencyMismatchError,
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
  /** Non-negative whole-number item quantity on the order line. */
  readonly quantity: number;
  /** Optional discounts applied to this order line. */
  readonly discounts?: readonly LineDiscount[];
  /** Optional tax rule for this order line (added at checkout or included in prices). */
  readonly tax?: LineTax;
}

export interface LineRefundResult {
  readonly kind: PriceMistakeKind;
  /** Signed per-unit difference before discounts and tax: unitPriceCharged - intendedUnitPrice. */
  readonly unitDifference: Money;
  /** Share of a gross overcharge already covered by discounts (0 for undercharges). */
  readonly discountReduction: Money;
  /** Extra tax refunded on an overcharge when tax was added at checkout (0 otherwise). */
  readonly taxAddition: Money;
  /** Non-negative amount owed to the customer (always 0 for undercharges). */
  readonly owedToCustomer: Money;
  /** Non-negative pre-tax merchant revenue loss on undercharges (always 0 for overcharges). */
  readonly merchantLoss: Money;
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
 * for a single order line, accounting for quantity, discounts, and tax.
 *
 * Rounding happens once per order line (half-up) using exact BigInt rationals.
 */
export function calculateLineRefund(input: LineRefundInput): LineRefundResult {
  const unitPriceCharged = assertNonNegativePrice(input.unitPriceCharged, "input.unitPriceCharged");
  const intendedUnitPrice = assertNonNegativePrice(
    input.intendedUnitPrice,
    "input.intendedUnitPrice",
  );

  const currency = unitPriceCharged.currency;
  const unitDifference = subtractMoney(unitPriceCharged, intendedUnitPrice);
  const grossDifference = multiplyMoney(unitDifference, input.quantity);
  const chargedSubtotal = multiplyMoney(unitPriceCharged, input.quantity);
  const intendedSubtotal = multiplyMoney(intendedUnitPrice, input.quantity);
  const zero = zeroMoney(currency);

  const { remainingNumerator, remainingDenominator, fixedDiscountTotal } = summarizeDiscounts(
    input.discounts ?? [],
    currency,
  );
  const addedTaxBps = extractAddedCheckoutTaxBps(input.tax);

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

    const totalOwedAmount =
      addedTaxBps > 0
        ? toSafeNumber(
            divideRoundHalfUp(
              preTaxSignedDiffNum * (HUNDRED_PERCENT_BIGINT + BigInt(addedTaxBps)),
              remainingDenominator * HUNDRED_PERCENT_BIGINT,
            ),
            "owedToCustomer",
          )
        : preTaxOvercharge;

    if (totalOwedAmount > 0) {
      const owedToCustomer = createMoney(totalOwedAmount, currency);
      const discountReduction = createMoney(
        Math.max(0, grossDifference.amount - preTaxOvercharge),
        currency,
      );
      const taxAddition = createMoney(totalOwedAmount - preTaxOvercharge, currency);
      return {
        kind: "overcharge",
        unitDifference,
        discountReduction,
        taxAddition,
        owedToCustomer,
        merchantLoss: zero,
      };
    }

    return {
      kind: "none",
      unitDifference,
      discountReduction: grossDifference.amount > 0 ? grossDifference : zero,
      taxAddition: zero,
      owedToCustomer: zero,
      merchantLoss: zero,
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
        unitDifference,
        discountReduction: zero,
        taxAddition: zero,
        owedToCustomer: zero,
        merchantLoss: createMoney(-preTaxSignedDiff, currency),
      };
    }
  }

  return {
    kind: "none",
    unitDifference,
    discountReduction: grossDifference.amount > 0 ? grossDifference : zero,
    taxAddition: zero,
    owedToCustomer: zero,
    merchantLoss: zero,
  };
}
