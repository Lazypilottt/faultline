/**
 * Seeded random numbers. Each named stream is independent, so adding a draw to
 * one part of a run (say, the workload) never shifts another (the fault schedule).
 */
export class Rng {
  #state: number;

  constructor(seed: number, stream = '') {
    let h = 0x811c9dc5;
    for (const char of `${seed}/${stream}`) {
      h = Math.imul(h ^ char.codePointAt(0)!, 0x01000193);
    }
    this.#state = h >>> 0;
  }

  /** A float in [0, 1). This is mulberry32. */
  next(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0;
    let t = this.#state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** An integer in [min, max], both inclusive. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error('cannot pick from an empty list');
    return items[this.int(0, items.length - 1)]!;
  }

  shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  }
}
