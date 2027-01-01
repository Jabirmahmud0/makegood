export type RandomSeed = number | string;

export interface SeededRandom {
  /** Returns a uniformly distributed unsigned 32-bit integer in [0, 2^32 - 1]. */
  nextUint32(): number;
  /** Returns a uniformly distributed integer in [minInclusive, maxInclusive]. */
  nextInt(minInclusive: number, maxInclusive: number): number;
  /** Returns true with probability basisPoints / 10_000 (0 = never, 10_000 = always). */
  chanceBps(basisPoints: number): boolean;
  /** Picks one element uniformly from a non-empty array. */
  pick<T>(items: readonly T[]): T;
  /** Picks `count` distinct elements without replacement (returns a new array). */
  sample<T>(items: readonly T[], count: number): T[];
  /** Returns a deterministically shuffled copy of `items` (does not mutate input). */
  shuffle<T>(items: readonly T[]): T[];
  /** Derives an independent deterministic child generator for a named sub-stream. */
  fork(label: string): SeededRandom;
}

const UINT32_RANGE = 0x1_0000_0000;
const BASIS_POINTS_SCALE = 10_000;

function mixUint32(value: number): number {
  let state = value >>> 0;
  state = Math.imul(state ^ (state >>> 16), 0x85ebca6b) >>> 0;
  state = Math.imul(state ^ (state >>> 13), 0xc2b2ae35) >>> 0;
  return (state ^ (state >>> 16)) >>> 0;
}

function hashStringToUint32(input: string): number {
  // FNV-1a 32-bit hash over UTF-16 code units, followed by finalizer mixing.
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return mixUint32(hash);
}

function seedToUint32(seed: RandomSeed): number {
  if (typeof seed === "string") {
    if (seed.length === 0) {
      throw new RangeError("seed string must not be empty");
    }
    return hashStringToUint32(seed);
  }

  if (!Number.isSafeInteger(seed)) {
    throw new RangeError(`numeric seed (${String(seed)}) must be a safe integer`);
  }

  // Fold both 32-bit halves so distinct 53-bit integer seeds do not collide mod 2^32.
  const low = seed >>> 0;
  const high = Math.floor(seed / UINT32_RANGE) >>> 0;
  return mixUint32(low ^ mixUint32(high + 0x9e3779b9));
}

function createMulberry32(initialState: number): SeededRandom {
  let state = initialState >>> 0;

  function nextUint32(): number {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  }

  function nextInt(minInclusive: number, maxInclusive: number): number {
    if (!Number.isSafeInteger(minInclusive) || !Number.isSafeInteger(maxInclusive)) {
      throw new RangeError("minInclusive and maxInclusive must be safe integers");
    }
    if (maxInclusive < minInclusive) {
      throw new RangeError(
        `maxInclusive (${String(maxInclusive)}) must be >= minInclusive (${String(minInclusive)})`,
      );
    }
    if (minInclusive === maxInclusive) {
      return minInclusive;
    }

    const span = maxInclusive - minInclusive + 1;
    if (span <= UINT32_RANGE) {
      // Rejection sampling removes modulo bias so every integer in the range is equally likely.
      const limit = UINT32_RANGE - (UINT32_RANGE % span);
      let candidate = nextUint32();
      while (candidate >= limit) {
        candidate = nextUint32();
      }
      return minInclusive + (candidate % span);
    }

    // Span exceeds 32 bits: combine two 32-bit draws using BigInt rejection sampling.
    const bigSpan = BigInt(maxInclusive) - BigInt(minInclusive) + 1n;
    const max64 = 1n << 64n;
    const limit64 = max64 - (max64 % bigSpan);
    let draw64 = (BigInt(nextUint32()) << 32n) | BigInt(nextUint32());
    while (draw64 >= limit64) {
      draw64 = (BigInt(nextUint32()) << 32n) | BigInt(nextUint32());
    }
    return Number(BigInt(minInclusive) + (draw64 % bigSpan));
  }

  function chanceBps(basisPoints: number): boolean {
    if (!Number.isSafeInteger(basisPoints) || basisPoints < 0 || basisPoints > BASIS_POINTS_SCALE) {
      throw new RangeError(
        `basisPoints (${String(basisPoints)}) must be an integer between 0 and ${String(BASIS_POINTS_SCALE)}`,
      );
    }
    if (basisPoints === 0) {
      return false;
    }
    if (basisPoints === BASIS_POINTS_SCALE) {
      return true;
    }
    return nextInt(0, BASIS_POINTS_SCALE - 1) < basisPoints;
  }

  function pick<T>(items: readonly T[]): T {
    if (items.length === 0) {
      throw new RangeError("Cannot pick from an empty array");
    }
    const chosen = items[nextInt(0, items.length - 1)];
    if (chosen === undefined) {
      throw new RangeError("Picked element was unexpectedly undefined");
    }
    return chosen;
  }

  function shuffle<T>(items: readonly T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = nextInt(0, i);
      const current = copy[i];
      const swapTarget = copy[j];
      if (current !== undefined && swapTarget !== undefined) {
        copy[i] = swapTarget;
        copy[j] = current;
      }
    }
    return copy;
  }

  function sample<T>(items: readonly T[], count: number): T[] {
    if (!Number.isSafeInteger(count) || count < 0 || count > items.length) {
      throw new RangeError(
        `count (${String(count)}) must be an integer between 0 and items.length (${String(items.length)})`,
      );
    }
    return shuffle(items).slice(0, count);
  }

  function fork(label: string): SeededRandom {
    if (label.length === 0) {
      throw new RangeError("fork label must not be empty");
    }
    const mixed = mixUint32(nextUint32() ^ hashStringToUint32(label));
    return createMulberry32(mixed);
  }

  return {
    nextUint32,
    nextInt,
    chanceBps,
    pick,
    sample,
    shuffle,
    fork,
  };
}

/**
 * Creates a deterministic pseudo-random number generator from a numeric or string seed.
 */
export function createSeededRandom(seed: RandomSeed): SeededRandom {
  return createMulberry32(seedToUint32(seed));
}
