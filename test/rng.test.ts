import { describe, expect, it } from "vitest";
import { Rng } from "../src/core/rng.js";

describe("Rng", () => {
  it("is reproducible for the same seed", () => {
    const a = new Rng(123);
    const b = new Rng(123);
    for (let i = 0; i < 1000; i++) expect(a.nextU32()).toBe(b.nextU32());
  });

  it("differs between seeds", () => {
    const a = new Rng(1);
    const b = new Rng(2);
    const same = Array.from({ length: 100 }, () => a.nextU32() === b.nextU32()).filter(Boolean).length;
    expect(same).toBeLessThan(3);
  });

  it("matches the golden sequence (catches accidental algorithm changes)", () => {
    const r = new Rng(2026);
    expect(Array.from({ length: 4 }, () => r.nextU32())).toEqual(GOLDEN_2026);
  });

  it("produces floats in [0, 1) with a sane mean", () => {
    const r = new Rng(7);
    let sum = 0;
    for (let i = 0; i < 100_000; i++) {
      const x = r.nextFloat();
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
      sum += x;
    }
    expect(sum / 100_000).toBeCloseTo(0.5, 2);
  });

  it("nextInt stays in range and hits every value", () => {
    const r = new Rng(9);
    const seen = new Set<number>();
    for (let i = 0; i < 2000; i++) {
      const k = r.nextInt(7);
      expect(k).toBeGreaterThanOrEqual(0);
      expect(k).toBeLessThan(7);
      seen.add(k);
    }
    expect(seen.size).toBe(7);
  });

  it("shuffle is a permutation", () => {
    const arr = new Uint32Array(50).map((_, i) => i);
    new Rng(5).shuffle(arr);
    expect([...arr].sort((x, y) => x - y)).toEqual([...Array(50).keys()]);
  });

  it("rejects non-integer seeds and bad bounds", () => {
    expect(() => new Rng(1.5)).toThrow(RangeError);
    expect(() => new Rng(3).nextInt(0)).toThrow(RangeError);
  });
});

const GOLDEN_2026: number[] = [1588752412, 429169908, 3489657510, 696531325];
