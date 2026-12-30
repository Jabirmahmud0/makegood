import { createMoney, type Money } from "./money.js";

/**
 * Percentages are stored as integer basis points:
 * 1 basis point = 0.01%, 100 basis points = 1%, 10_000 basis points = 100%.
 */
export type BasisPoints = number;

export const BASIS_POINTS_PER_HUNDRED_PERCENT = 10_000;

const BASIS_POINTS_DENOMINATOR = BigInt(BASIS_POINTS_PER_HUNDRED_PERCENT);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

export function createBasisPoints(basisPoints: number): BasisPoints {
  if (!Number.isSafeInteger(basisPoints) || basisPoints < 0) {
    throw new RangeError(
      `basisPoints (${String(basisPoints)}) must be a non-negative safe integer`,
    );
  }
  return normalizeZero(basisPoints);
}

/**
 * Divides two BigInt values and rounds half away from zero (half-up on magnitude).
 * For example, 22.5 -> 23 and -22.5 -> -23.
 * Using BigInt keeps intermediate products exact and avoids floating-point drift.
 */
export function divideRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new RangeError(`denominator (${String(denominator)}) must be a positive integer`);
  }

  const isNegative = numerator < 0n;
  const absNumerator = isNegative ? -numerator : numerator;
  const quotient = absNumerator / denominator;
  const remainder = absNumerator % denominator;

  // remainder / denominator >= 1/2  <=>  remainder * 2 >= denominator
  const roundedMagnitude = remainder * 2n >= denominator ? quotient + 1n : quotient;
  return isNegative ? -roundedMagnitude : roundedMagnitude;
}

/**
 * Applies a basis-point percentage to a Money amount with half-up rounding.
 */
export function applyBasisPoints(money: Money, basisPoints: BasisPoints): Money {
  const validMoney = createMoney(money.amount, money.currency);
  const validBasisPoints = createBasisPoints(basisPoints);

  const rounded = divideRoundHalfUp(
    BigInt(validMoney.amount) * BigInt(validBasisPoints),
    BASIS_POINTS_DENOMINATOR,
  );

  if (rounded < MIN_SAFE_BIGINT || rounded > MAX_SAFE_BIGINT) {
    throw new RangeError(
      `Percentage result (${String(rounded)}) exceeds safe integer money bounds`,
    );
  }

  return createMoney(Number(rounded), validMoney.currency);
}
