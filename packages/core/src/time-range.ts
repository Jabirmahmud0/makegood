/**
 * A half-open UTC time range [startMs, endMs), stored as Unix epoch milliseconds.
 * Start is included and end is excluded so adjacent ranges never overlap or leave gaps.
 */
export interface UtcTimeRange {
  readonly startMs: number;
  readonly endMs: number;
}

function assertValidUtcTimestamp(ms: number, label: string): void {
  if (!Number.isSafeInteger(ms)) {
    throw new RangeError(`${label} must be a safe integer UTC timestamp in milliseconds`);
  }
}

export function createUtcTimeRange(startMs: number, endMs: number): UtcTimeRange {
  assertValidUtcTimestamp(startMs, "startMs");
  assertValidUtcTimestamp(endMs, "endMs");

  if (endMs < startMs) {
    throw new RangeError(
      `endMs (${String(endMs)}) must be greater than or equal to startMs (${String(startMs)})`,
    );
  }

  return { startMs, endMs };
}

/**
 * Checks whether a UTC timestamp falls inside the half-open range [startMs, endMs).
 */
export function isWithinUtcTimeRange(range: UtcTimeRange, timestampMs: number): boolean {
  assertValidUtcTimestamp(range.startMs, "range.startMs");
  assertValidUtcTimestamp(range.endMs, "range.endMs");
  assertValidUtcTimestamp(timestampMs, "timestampMs");

  if (range.endMs < range.startMs) {
    throw new RangeError(
      `range.endMs (${String(range.endMs)}) must be greater than or equal to range.startMs (${String(range.startMs)})`,
    );
  }

  return timestampMs >= range.startMs && timestampMs < range.endMs;
}
