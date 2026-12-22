import * as fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { generateWorkload, historyEvent, jobOptions, parseJsonl, Rng, toJsonl } from '../src/index.ts';

describe('Rng', () => {
  test('the same seed and stream give the same numbers', async () => {
    await fc.assert(
      fc.property(fc.nat(), fc.string(), (seed, stream) => {
        const [a, b] = [new Rng(seed, stream), new Rng(seed, stream)];
        for (let i = 0; i < 20; i++) expect(a.next()).toBe(b.next());
      }),
    );
  });

  test('streams differ, and so do neighbouring seeds', () => {
    expect(new Rng(1, 'a').next()).not.toBe(new Rng(1, 'b').next());
    const first = Array.from({ length: 1000 }, (_, seed) => new Rng(seed, 'faults').next());
    expect(new Set(first).size).toBe(1000);
  });

  test('int stays in range and reaches both ends', () => {
    const rng = new Rng(7);
    const seen = new Set(Array.from({ length: 500 }, () => rng.int(2, 5)));
    expect([...seen].sort()).toEqual([2, 3, 4, 5]);
  });
});

describe('generateWorkload', () => {
  const base = { kind: 'jobs', seed: 42, ratePerSec: 10, durationMs: 60_000 } as const;

  test('is a function of its inputs', () => {
    const p = { ...base, options: jobOptions, concurrencyLimit: 3 };
    expect(generateWorkload(p)).toEqual(generateWorkload(p));
    expect(generateWorkload(p)).not.toEqual(generateWorkload({ ...p, seed: 43 }));
  });

  test('IDs are unique and options appear only when asked for', () => {
    const plain = generateWorkload({ ...base, options: [] });
    if (plain.kind !== 'jobs') throw new Error('wrong kind');
    expect(new Set(plain.jobs.map((j) => j.id)).size).toBe(600);
    for (const job of plain.jobs) {
      expect(Object.keys(job).sort()).toEqual(['durationMs', 'failFirst', 'id', 'maxAttempts']);
      expect(job.failFirst).toBe(0);
    }
  });

  test('some jobs recover from failures, and some use up all their attempts', () => {
    const w = generateWorkload({ ...base, options: ['retries'] });
    if (w.kind !== 'jobs') throw new Error('wrong kind');
    const failing = w.jobs.filter((j) => j.failFirst > 0);
    expect(failing.some((j) => j.failFirst < j.maxAttempts)).toBe(true);
    expect(failing.some((j) => j.failFirst === j.maxAttempts)).toBe(true);
    expect(failing.length).toBeLessThan(w.jobs.length / 3);
  });

  test('turning on one option does not change the others', () => {
    const delays = (options: ('delay' | 'priority')[]) => {
      const w = generateWorkload({ ...base, options });
      return w.kind === 'jobs' ? w.jobs.map((j) => j.delayMs) : [];
    };
    expect(delays(['delay'])).toEqual(delays(['delay', 'priority']));
  });
});

test('JSONL round-trips, and a bad line is reported by number', () => {
  const event = { op: 'start', phase: 'ok', id: 'a', node: 'worker-1', wall: 1, mono: 2 } as const;
  expect(parseJsonl(toJsonl([event, event]), historyEvent)).toEqual([event, event]);
  expect(() => parseJsonl(`${JSON.stringify(event)}\n{"op":`, historyEvent)).toThrow('line 2');
});
