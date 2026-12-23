import { faultTypes, type FaultEvent } from '@faultline/protocol';
import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { shrinkSchedule, type Schedule } from '../src/index.ts';

const runs = { numRuns: 2000 };

const schedule = (min: number, max: number) =>
  fc
    .array(
      fc.record({
        type: fc.constantFrom(...faultTypes),
        durationMs: fc.integer({ min: 0, max: 60_000 }),
        targets: fc.subarray(['worker-1', 'worker-2', 'worker-3'], { minLength: 1 }),
      }),
      { minLength: min, maxLength: max },
    )
    .map((faults) => faults.map((f, i): FaultEvent => ({ ...f, id: `fault-${i}`, at: i * 1000 })));

const idsOf = (s: Schedule) => s.map((e) => e.id);

test('keeps exactly the faults that matter', async () => {
  await fc.assert(
    fc.asyncProperty(
      schedule(1, 20).chain((s) =>
        fc.record({
          s: fc.constant(s),
          needed: fc.subarray(idsOf(s), { maxLength: Math.min(3, s.length) }),
          parallel: fc.integer({ min: 1, max: 4 }),
        }),
      ),
      async ({ s, needed, parallel }) => {
        const result = await shrinkSchedule(s, {
          parallel,
          stillFails: (t) => Promise.resolve(needed.every((id) => idsOf(t).includes(id))),
        });
        expect(idsOf(result!.schedule)).toEqual(needed);
      },
    ),
    runs,
  );
});

test('for any bug at all, no single fault can be left out of the result', async () => {
  await fc.assert(
    fc.asyncProperty(schedule(1, 12), fc.func(fc.boolean()), async (s, buggy) => {
      const fails = (t: Schedule) =>
        Promise.resolve(t.length === s.length || (t.length > 0 && buggy(idsOf(t))));
      // Durations are left alone, so the verdict depends only on which faults are there.
      const result = await shrinkSchedule(s, { stillFails: fails, minDurationMs: Infinity });
      expect(await fails(result!.schedule)).toBe(true);
      if (result!.schedule.length < 2) return;
      for (const e of result!.schedule) {
        expect(await fails(result!.schedule.filter((x) => x !== e))).toBe(false);
      }
    }),
    runs,
  );
});

test('shortens durations and drops targets, but not below what the bug needs', async () => {
  await fc.assert(
    fc.asyncProperty(
      schedule(1, 6),
      fc.integer({ min: 0, max: 5 }),
      fc.integer({ min: 0, max: 30_000 }),
      async (s, pick, needMs) => {
        const key = s[pick % s.length]!;
        key.durationMs += needMs;
        const target = key.targets[0]!;
        const result = await shrinkSchedule(s, {
          stillFails: (t) =>
            Promise.resolve(
              t.some((e) => e.id === key.id && e.durationMs >= needMs && e.targets.includes(target)),
            ),
        });
        const [only, ...rest] = result!.schedule;
        expect(rest).toEqual([]);
        expect(only!.targets).toEqual([target]);
        expect(only!.durationMs).toBeGreaterThanOrEqual(needMs);
        expect(only!.durationMs).toBeLessThanOrEqual(Math.max(2 * needMs + 1, 1001, 0));
      },
    ),
    runs,
  );
});

test('a bug that needs no fault gives an empty schedule at once', async () => {
  const [s] = await fc.sample(schedule(20, 20), { numRuns: 1 });
  expect(await shrinkSchedule(s!, { stillFails: () => Promise.resolve(true) })).toEqual({
    schedule: [],
    tried: 2,
  });
});

test('a finding that does not come back is not shrunk', async () => {
  const [s] = await fc.sample(schedule(5, 5), { numRuns: 1 });
  expect(await shrinkSchedule(s!, { stillFails: () => Promise.resolve(false) })).toBeUndefined();
});

test('finding one fault among twenty takes few runs, and never too many at once', async () => {
  const samples = await fc.sample(schedule(20, 20), { numRuns: 200 });
  for (const [s, id] of samples.flatMap((s) => s.map(({ id }) => [s, id] as const))) {
    let running = 0;
    let most = 0;
    const result = await shrinkSchedule(s, {
      parallel: 3,
      minDurationMs: Infinity,
      stillFails: async (t) => {
        most = Math.max(most, ++running);
        await Promise.resolve();
        running--;
        return t.length > 0 && idsOf(t).includes(id) && t.every((e) => e.targets.length > 0);
      },
    });
    expect(idsOf(result!.schedule)).toEqual([id]);
    // The original and the empty schedule, five halvings (20, 10, 5, 3, 2) with two halves
    // each, and then one of three targets and one of the two left to drop.
    expect(result!.tried).toBeLessThanOrEqual(2 + 5 * 2 + 3 + 2);
    expect(most).toBeLessThanOrEqual(3);
  }
});
