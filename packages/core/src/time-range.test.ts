import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createUtcTimeRange, isWithinUtcTimeRange } from "./time-range.js";

const T_14_00 = Date.UTC(2026, 11, 30, 14, 0, 0);
const T_15_00 = Date.UTC(2026, 11, 30, 15, 0, 0);
const T_16_00 = Date.UTC(2026, 11, 30, 16, 0, 0);

describe("UTC half-open time ranges", () => {
  it("includes the start timestamp and timestamps strictly inside the range", () => {
    const range = createUtcTimeRange(T_14_00, T_16_00);

    expect(isWithinUtcTimeRange(range, T_14_00)).toBe(true);
    expect(isWithinUtcTimeRange(range, T_15_00)).toBe(true);
    expect(isWithinUtcTimeRange(range, T_16_00 - 1)).toBe(true);
  });

  it("excludes the end timestamp and timestamps outside the range", () => {
    const range = createUtcTimeRange(T_14_00, T_16_00);

    expect(isWithinUtcTimeRange(range, T_14_00 - 1)).toBe(false);
    expect(isWithinUtcTimeRange(range, T_16_00)).toBe(false);
    expect(isWithinUtcTimeRange(range, T_16_00 + 1)).toBe(false);
  });

  it("treats an empty range where start equals end as containing nothing", () => {
    const emptyRange = createUtcTimeRange(T_14_00, T_14_00);

    expect(isWithinUtcTimeRange(emptyRange, T_14_00)).toBe(false);
  });

  it("rejects inverted ranges and non-integer timestamps", () => {
    expect(() => createUtcTimeRange(T_16_00, T_14_00)).toThrow(RangeError);
    expect(() => createUtcTimeRange(Number.NaN, T_16_00)).toThrow(RangeError);
    expect(() => createUtcTimeRange(T_14_00, 14.5)).toThrow(RangeError);

    const validRange = createUtcTimeRange(T_14_00, T_16_00);
    expect(() => isWithinUtcTimeRange(validRange, Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => isWithinUtcTimeRange({ startMs: T_16_00, endMs: T_14_00 }, T_15_00)).toThrow(
      RangeError,
    );
  });

  it("partitions [a, c) into [a, b) and [b, c) with no overlap and no gap", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 2_000_000_000_000 }),
        fc.integer({ min: 0, max: 1_000_000_000 }),
        fc.integer({ min: 0, max: 1_000_000_000 }),
        fc.integer({ min: -100_000, max: 2_000_100_000 }),
        (start, firstLength, secondLength, offset) => {
          const mid = start + firstLength;
          const end = mid + secondLength;
          const timestamp = start + offset;

          const whole = createUtcTimeRange(start, end);
          const first = createUtcTimeRange(start, mid);
          const second = createUtcTimeRange(mid, end);

          const inWhole = isWithinUtcTimeRange(whole, timestamp);
          const inFirst = isWithinUtcTimeRange(first, timestamp);
          const inSecond = isWithinUtcTimeRange(second, timestamp);

          // Adjacent half-open ranges must never both contain the same timestamp.
          expect(inFirst && inSecond).toBe(false);
          // Together they must match the combined range exactly.
          expect(inFirst || inSecond).toBe(inWhole);
        },
      ),
    );
  });
});
