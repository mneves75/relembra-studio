import { createHash } from "node:crypto";

export interface Rng {
  next(): number;
  int(max: number): number;
  between(lo: number, hi: number): number;
  bool(): boolean;
  pick<T>(items: readonly T[]): T;
  chars(alphabet: string, length: number): string;
  word(): string;
  shuffle<T>(items: readonly T[]): T[];
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRng(seed: number): Rng {
  const next = createMulberry32(seed);
  const int = (max: number) => Math.floor(next() * max);
  const between = (lo: number, hi: number) => lo + int(hi - lo + 1);
  const chars = (alphabet: string, length: number) =>
    Array.from({ length }, () => alphabet[int(alphabet.length)]).join("");
  return {
    next,
    int,
    between,
    bool: () => int(2) === 1,
    pick: <T>(items: readonly T[]) => items[int(items.length)] as T,
    chars,
    word: () => chars("abcdefghijklmnopqrstuvwxyz", between(3, 10)),
    shuffle<T>(items: readonly T[]): T[] {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = int(i + 1);
        [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
      }
      return copy;
    },
  };
}

function seedFromName(name: string): number {
  return createHash("sha256").update(name).digest().readUInt32BE(0);
}

/** Deterministic seeded property runner with seed replay via STUDIO_PROPERTY_SEED. */
export async function forAll(
  name: string,
  runs: number,
  body: (rng: Rng, seed: number) => void | Promise<void>,
): Promise<void> {
  const seedEnv = process.env["STUDIO_PROPERTY_SEED"];
  const runsEnv = process.env["STUDIO_PROPERTY_RUNS"];
  const start = seedEnv === undefined ? seedFromName(name) : Number(seedEnv) >>> 0;
  const count = runsEnv === undefined ? runs : Math.max(1, Number(runsEnv) | 0);
  for (let i = 0; i < count; i++) {
    const seed = (start + i) >>> 0;
    try {
      await body(makeRng(seed), seed);
    } catch (err) {
      const replay = `STUDIO_PROPERTY_SEED=${seed} STUDIO_PROPERTY_RUNS=1`;
      throw new Error(`property "${name}" failed at seed ${seed} (${replay})`, { cause: err });
    }
  }
}

export const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
