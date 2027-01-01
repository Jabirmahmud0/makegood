import { describe, expect, it } from "vitest";
import { createSeededRandom } from "./random.js";

describe("Seeded random generator", () => {
  it("produces the exact same sequence for the same numeric or string seed", () => {
    const numA = createSeededRandom(42);
    const numB = createSeededRandom(42);
    const seqA = Array.from({ length: 20 }, () => numA.nextUint32());
    const seqB = Array.from({ length: 20 }, () => numB.nextUint32());
    expect(seqA).toEqual(seqB);

    const strA = createSeededRandom("makegood-demo-2026");
    const strB = createSeededRandom("makegood-demo-2026");
    const strSeqA = Array.from({ length: 20 }, () => strA.nextInt(1, 10_000));
    const strSeqB = Array.from({ length: 20 }, () => strB.nextInt(1, 10_000));
    expect(strSeqA).toEqual(strSeqB);
  });

  it("produces different sequences for different seeds, including seeds > 2^32", () => {
    const a = createSeededRandom(1);
    const b = createSeededRandom(2);
    const highA = createSeededRandom(1);
    const highB = createSeededRandom(1 + 0x1_0000_0000);

    const drawsA = Array.from({ length: 10 }, () => a.nextUint32());
    const drawsB = Array.from({ length: 10 }, () => b.nextUint32());
    expect(drawsA).not.toEqual(drawsB);

    const highDrawsA = Array.from({ length: 10 }, () => highA.nextUint32());
    const highDrawsB = Array.from({ length: 10 }, () => highB.nextUint32());
    expect(highDrawsA).not.toEqual(highDrawsB);
  });

  it("respects inclusive integer bounds, chanceBps boundaries, pick, sample, shuffle, and fork", () => {
    const rng = createSeededRandom("helpers");

    for (let i = 0; i < 100; i += 1) {
      const value = rng.nextInt(-5, 5);
      expect(Number.isSafeInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(-5);
      expect(value).toBeLessThanOrEqual(5);
    }

    expect(rng.nextInt(7, 7)).toBe(7);
    expect(rng.chanceBps(0)).toBe(false);
    expect(rng.chanceBps(10_000)).toBe(true);

    const source = ["a", "b", "c", "d", "e"] as const;
    const picked = rng.pick(source);
    expect(source).toContain(picked);

    const sampled = rng.sample(source, 3);
    expect(sampled).toHaveLength(3);
    expect(new Set(sampled).size).toBe(3);

    const shuffled = rng.shuffle(source);
    expect([...shuffled].sort()).toEqual([...source]);
    expect(source).toEqual(["a", "b", "c", "d", "e"]);

    const fork1 = createSeededRandom(99).fork("orders");
    const fork2 = createSeededRandom(99).fork("orders");
    const forkOther = createSeededRandom(99).fork("catalog");
    expect(fork1.nextUint32()).toBe(fork2.nextUint32());
    expect(fork1.nextUint32()).not.toBe(forkOther.nextUint32());
  });

  it("rejects invalid seeds, bounds, and arguments", () => {
    expect(() => createSeededRandom("")).toThrow(RangeError);
    expect(() => createSeededRandom(1.5)).toThrow(RangeError);
    expect(() => createSeededRandom(Number.NaN)).toThrow(RangeError);

    const rng = createSeededRandom(1);
    expect(() => rng.nextInt(10, 5)).toThrow(RangeError);
    expect(() => rng.nextInt(1.2, 5)).toThrow(RangeError);
    expect(() => rng.chanceBps(-1)).toThrow(RangeError);
    expect(() => rng.chanceBps(10_001)).toThrow(RangeError);
    expect(() => rng.pick([])).toThrow(RangeError);
    expect(() => rng.sample(["a", "b"], 3)).toThrow(RangeError);
    expect(() => rng.fork("")).toThrow(RangeError);
  });
});
