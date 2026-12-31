import { createMoney, multiplyMoney, subtractMoney, zeroMoney, type Money } from "./money.js";

export type PriceMistakeKind = "overcharge" | "undercharge" | "none";

export interface LineRefundInput {
  /** Unit price charged before discounts, in the smallest currency unit. */
  readonly unitPriceCharged: Money;
  /** Merchant-confirmed intended unit price, in the smallest currency unit. */
  readonly intendedUnitPrice: Money;
  /** Non-negative whole-number item quantity on the order line. */
  readonly quantity: number;
}

export interface LineRefundResult {
  readonly kind: PriceMistakeKind;
  /** Signed per-unit difference: unitPriceCharged - intendedUnitPrice. */
  readonly unitDifference: Money;
  /** Non-negative amount owed to the customer (always 0 for undercharges). */
  readonly owedToCustomer: Money;
  /** Non-negative merchant revenue loss on undercharges (always 0 for overcharges). */
  readonly merchantLoss: Money;
}

function assertNonNegativePrice(price: Money, label: string): Money {
  const valid = createMoney(price.amount, price.currency);
  if (valid.amount < 0) {
    throw new RangeError(`${label} (${String(valid.amount)}) cannot be negative`);
  }
  return valid;
}

/**
 * Calculates the gross overcharge owed to a customer (or merchant loss on an undercharge)
 * for a single order line based on unit prices and quantity.
 */
export function calculateLineRefund(input: LineRefundInput): LineRefundResult {
  const unitPriceCharged = assertNonNegativePrice(input.unitPriceCharged, "input.unitPriceCharged");
  const intendedUnitPrice = assertNonNegativePrice(
    input.intendedUnitPrice,
    "input.intendedUnitPrice",
  );

  const unitDifference = subtractMoney(unitPriceCharged, intendedUnitPrice);
  const grossDifference = multiplyMoney(unitDifference, input.quantity);
  const zero = zeroMoney(unitPriceCharged.currency);

  if (grossDifference.amount > 0) {
    return {
      kind: "overcharge",
      unitDifference,
      owedToCustomer: grossDifference,
      merchantLoss: zero,
    };
  }

  if (grossDifference.amount < 0) {
    return {
      kind: "undercharge",
      unitDifference,
      owedToCustomer: zero,
      // Undercharges are never billed to the customer in v1; track merchant loss separately.
      merchantLoss: createMoney(-grossDifference.amount, unitPriceCharged.currency),
    };
  }

  return {
    kind: "none",
    unitDifference,
    owedToCustomer: zero,
    merchantLoss: zero,
  };
}
