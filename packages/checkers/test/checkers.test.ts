import type { LedgerRow } from '@faultline/protocol';
import * as fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import {
  checkers,
  defaultParams,
  indexRun,
  propertyNames,
  type CheckParams,
  type Property,
} from '../src/index.ts';
import {
  anyRun,
  completed,
  correctRun,
  effect,
  event,
  ledgerOf,
  setFinal,
  type Synthetic,
} from './synthetic.ts';

const runs = { numRuns: 10_000 };

const check = (property: Property, s: Synthetic, params: Partial<CheckParams> = {}) =>
  checkers[property](indexRun(s.history, ledgerOf(s)), { ...defaultParams, ...params });

const flagged = (property: Property, s: Synthetic, params: Partial<CheckParams> = {}) =>
  new Set(check(property, s, params).anomalies.flatMap((a) => a.ids));

/** Plant an anomaly in up to three of the jobs that qualify. Returns their IDs. */
function plant(s: Synthetic, candidates: string[], how: (id: string) => void): Set<string> {
  const chosen = s.rng.shuffle(candidates).slice(0, 3);
  chosen.forEach(how);
  return new Set(chosen);
}
const ids = (
  s: Synthetic,
  want: (job: NonNullable<ReturnType<Synthetic['jobs']['get']>>, id: string) => boolean,
) => [...s.jobs].filter(([id, job]) => want(job, id)).map(([id]) => id);

describe('no false alarms on correct histories', () => {
  test.each(propertyNames)('%s', async (property) => {
    await fc.assert(
      fc.property(anyRun, (s) => {
        expect(check(property, s).anomalies).toEqual([]);
      }),
      runs,
    );
  });
});

describe('every planted anomaly is found, and nothing else', () => {
  /** Runs where nothing qualified do not count, so check that most do. */
  async function property(prop: Property, inject: (s: Synthetic) => Set<string>, params = {}) {
    let planted = 0;
    await fc.assert(
      fc.property(anyRun, (s) => {
        const expected = inject(s);
        planted += expected.size;
        expect(flagged(prop, s, params)).toEqual(expected);
      }),
      runs,
    );
    expect(planted).toBeGreaterThan(runs.numRuns / 10);
  }

  const independent = (s: Synthetic) =>
    ids(s, (j, id) => j.acknowledged && !j.spec.dedupKey && completed(s, id).length > 0);

  test('no_lost_work: a job that vanished, or was cut off halfway, yet was acknowledged', () =>
    property('no_lost_work', (s) =>
      plant(s, independent(s), (id) => {
        const halfway = s.rng.chance(0.5);
        s.effects = s.effects.filter((e) => e.job_or_step_id !== id);
        if (halfway) s.effects.push(effect(id, 1, 5, null));
        setFinal(s, id, s.rng.pick(['completed', 'missing', 'unknown'] as const));
      }),
    ));

  test('no_lost_work: work still pending is reported apart from lost work', async () => {
    await fc.assert(
      fc.property(anyRun, (s) => {
        const expected = plant(s, independent(s), (id) => {
          s.effects = s.effects.filter((e) => e.job_or_step_id !== id);
          setFinal(s, id, 'pending');
        });
        const { anomalies } = check('no_lost_work', s);
        expect(new Set(anomalies.flatMap((a) => a.ids))).toEqual(expected);
        for (const a of anomalies) expect(a.category).toBe('unfinished');
      }),
      runs,
    );
  });

  test('at_most_n_runs: a second completion', () =>
    property('at_most_n_runs', (s) =>
      plant(
        s,
        ids(s, (_, id) => completed(s, id).length > 0),
        (id) => s.effects.push(effect(id, 1, 9e9, 9e9 + 1, { worker: 'worker-9' })),
      ),
    ));

  test('retry_bound: one failed attempt too many', () =>
    property('retry_bound', (s) =>
      plant(
        s,
        ids(s, (_, id) => s.effects.some((e) => e.job_or_step_id === id)),
        (id) => {
          const { maxAttempts } = s.jobs.get(id)!.spec;
          s.effects = s.effects.filter((e) => e.job_or_step_id !== id);
          for (let i = 1; i <= maxAttempts + 1; i++)
            s.effects.push(effect(id, i, i, i + 1, { outcome: 'error' }));
        },
      ),
    ));

  test('retry_bound: with `executions`, crashed attempts count too', () =>
    property(
      'retry_bound',
      (s) => {
        s.effects = s.effects.filter((e) => e.outcome !== null);
        return plant(
          s,
          ids(s, (_, id) => s.effects.some((e) => e.job_or_step_id === id)),
          (id) => {
            const { maxAttempts } = s.jobs.get(id)!.spec;
            for (let i = 0; i <= maxAttempts; i++) s.effects.push(effect(id, 1, i, null));
          },
        );
      },
      { count: 'executions' },
    ));

  test('retry_bound: with `attempts`, repeating an attempt under its old number is fine', async () => {
    await fc.assert(
      fc.property(anyRun, (s) => {
        plant(
          s,
          ids(s, (_, id) => s.effects.some((e) => e.job_or_step_id === id)),
          (id) => {
            for (let i = 0; i < 6; i++) s.effects.push(effect(id, 1, 9e9, 9e9 + 1, { outcome: 'error' }));
          },
        );
        expect(flagged('retry_bound', s, { count: 'attempts' })).toEqual(new Set());
      }),
      runs,
    );
  });

  test('retry_bound: with `attempts`, a number above the maximum is found', () =>
    property(
      'retry_bound',
      (s) =>
        plant(
          s,
          ids(s, (_, id) => s.effects.some((e) => e.job_or_step_id === id)),
          (id) => {
            const { maxAttempts } = s.jobs.get(id)!.spec;
            for (let i = 1; i <= maxAttempts + 1; i++) s.effects.push(effect(id, i, i, null));
          },
        ),
      { count: 'attempts' },
    ));

  test('no_early_start: a start before the delay is over', () =>
    property('no_early_start', (s) =>
      plant(
        s,
        ids(s, (j, id) => (j.spec.delayMs ?? 0) > 0 && s.effects.some((e) => e.job_or_step_id === id)),
        (id) => {
          const first = s.effects.find((e) => e.job_or_step_id === id)!;
          first.mono_start = s.jobs.get(id)!.dueUs - s.rng.int(101, 5000) * 1000;
        },
      ),
    ));

  test('dedup_key_suppresses: a suppressed job that ran anyway', () =>
    property('dedup_key_suppresses', (s) => {
      const partner = (id: string) => {
        const key = s.jobs.get(id)!.spec.dedupKey;
        return ids(s, (j, other) => other !== id && j.spec.dedupKey === key)[0]!;
      };
      const suppressed = ids(s, (j, id) => {
        // Without an acknowledged first job, nobody can say when the key took hold.
        if (!j.suppressed || !s.jobs.get(partner(id))!.acknowledged) return false;
        return completed(s, partner(id)).length > 0;
      });
      const planted = plant(s, suppressed, (id) => s.effects.push(effect(id, 1, 9e9, 9e9 + 1)));
      return new Set([...planted].flatMap((id) => [id, partner(id)]));
    }));

  test('concurrency_limit: as many extra jobs as the limit, inside a running one', async () => {
    await fc.assert(
      fc.property(anyRun, (s) => {
        const host = s.effects.find((e) => e.mono_end !== null);
        if (!host) return;
        for (let i = 0; i < s.limit; i++) {
          s.effects.push(effect(`extra-${i}`, 1, host.mono_start, host.mono_end));
        }
        const { anomalies } = check('concurrency_limit', s);
        expect(anomalies.length).toBeGreaterThan(0);
        const found = anomalies.flatMap((a) => a.ids);
        expect(found).toContain(host.job_or_step_id);
        for (let i = 0; i < s.limit; i++) expect(found).toContain(`extra-${i}`);
      }),
      runs,
    );
  });
});

test('concurrency_limit agrees with a brute-force count on arbitrary intervals', async () => {
  const interval = fc.record({ start: fc.nat(60), length: fc.integer({ min: 1, max: 20 }) });
  await fc.assert(
    fc.property(fc.array(interval, { maxLength: 15 }), fc.integer({ min: 1, max: 5 }), (list, limit) => {
      const ledger: LedgerRow[] = list.map((x, i) => effect(`j${i}`, 1, x.start, x.start + x.length));
      const history = [event('marker', 'ok', 'workload', 0, { concurrencyLimit: limit })];
      const result = checkers.concurrency_limit(indexRun(history, ledger), defaultParams);
      const countAt = (t: number) => list.filter((x) => x.start <= t && t < x.start + x.length).length;
      const peak = Math.max(0, ...list.map((x) => countAt(x.start)));
      expect(result.stats.peak).toBe(peak);
      expect(result.anomalies.length > 0).toBe(peak > limit);
    }),
    runs,
  );
});

describe('edge cases', () => {
  test('a job collapsed into one that ended up failed is not lost', () => {
    const spec = (id: string) => ({ id, durationMs: 1, maxAttempts: 1, failFirst: 1, dedupKey: 'k' });
    const history = [
      event('enqueue', 'invoke', 'a', 0, { spec: spec('a') }),
      event('enqueue', 'info', 'a', 1),
      event('enqueue', 'invoke', 'b', 2, { spec: spec('b') }),
      event('enqueue', 'ok', 'b', 3, { deduplicated: true }),
      event('final', 'ok', 'a', 9, { state: 'failed' }),
      event('final', 'ok', 'b', 9, { state: 'missing' }),
    ];
    const run = indexRun(history, [effect('a', 1, 4, 5, { outcome: 'error' })]);
    expect(checkers.no_lost_work(run, defaultParams).anomalies).toEqual([]);
  });

  test('a request with an unknown outcome is never counted as lost', () => {
    const s = correctRun(1, 1);
    const spec = { id: 'x', durationMs: 1, maxAttempts: 1, failFirst: 0 };
    s.history = [
      event('enqueue', 'invoke', 'x', 0, { spec }),
      event('enqueue', 'info', 'x', 1),
      event('final', 'ok', 'x', 2, { state: 'missing' }),
    ];
    s.effects = [];
    expect(check('no_lost_work', s)).toMatchObject({ checked: 0, anomalies: [] });
  });

  test('a rerun after the first job finished counts against `forever` keys only', () => {
    const spec = (id: string) => ({ id, durationMs: 1, maxAttempts: 1, failFirst: 0, dedupKey: 'k' });
    const s = correctRun(1, 1);
    s.history = [
      event('enqueue', 'invoke', 'a', 0, { spec: spec('a') }),
      event('enqueue', 'ok', 'a', 1),
      event('enqueue', 'invoke', 'b', 100, { spec: spec('b') }),
      event('enqueue', 'ok', 'b', 101),
    ];
    s.effects = [effect('a', 1, 10, 20), effect('b', 1, 110, 120)];
    expect(check('dedup_key_suppresses', s).anomalies).toEqual([]);
    expect(check('dedup_key_suppresses', s).stats).toEqual({ ranAgainOutsideWindow: 1 });
    expect(flagged('dedup_key_suppresses', s, { window: 'forever' })).toEqual(new Set(['a', 'b']));
  });

  test('an empty run judges nothing', () => {
    for (const property of propertyNames) {
      expect(checkers[property](indexRun([], []), defaultParams)).toMatchObject({
        checked: 0,
        anomalies: [],
      });
    }
  });
});
