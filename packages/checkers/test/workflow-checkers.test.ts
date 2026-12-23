import * as fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { checkers, defaultParams, indexRun, type Property } from '../src/index.ts';
import { event } from './synthetic.ts';
import { anyWorkflows, cutOff, stepEffect, type SyntheticWorkflows } from './synthetic-workflows.ts';

const runs = { numRuns: 10_000 };
const properties = ['workflow_completes', 'step_not_rerun', 'activity_runs', 'workflow_dedup'] as const;

const check = (property: Property, s: SyntheticWorkflows) =>
  checkers[property](
    indexRun(
      s.history,
      [...s.effects].sort((a, b) => a.started_at - b.started_at),
    ),
    defaultParams,
  );
const found = (property: Property, s: SyntheticWorkflows) =>
  new Set(check(property, s).anomalies.flatMap((a) => a.ids.map((id) => `${a.category} ${id}`)));

const stepsOf = (s: SyntheticWorkflows, id: string, step: number) =>
  s.effects.filter((e) => e.job_or_step_id === `${id}/${step}`);
const lastEnd = (s: SyntheticWorkflows) => Math.max(...s.effects.map((e) => e.mono_end ?? e.mono_start));

/** Plant an anomaly in up to three workflows that ran and qualify, and expect exactly those back. */
async function property(
  prop: Property,
  wants: (w: NonNullable<ReturnType<SyntheticWorkflows['workflows']['get']>>) => boolean,
  inject: (s: SyntheticWorkflows, id: string) => string,
) {
  let planted = 0;
  await fc.assert(
    fc.property(anyWorkflows, (s) => {
      const candidates = [...s.workflows].filter(([, w]) => w.ran && wants(w)).map(([id]) => id);
      const chosen = s.rng.shuffle(candidates).slice(0, 3);
      const expected = new Set(chosen.map((id) => inject(s, id)));
      planted += expected.size;
      expect(found(prop, s)).toEqual(expected);
    }),
    runs,
  );
  expect(planted).toBeGreaterThan(runs.numRuns / 10);
}

describe('no false alarms on correct workflow histories', () => {
  test.each(properties)('%s', async (prop) => {
    await fc.assert(
      fc.property(anyWorkflows, (s) => {
        expect(check(prop, s).anomalies).toEqual([]);
      }),
      runs,
    );
  });
});

describe('planted workflow anomalies are found, and nothing else', () => {
  test('workflow_completes: a completed workflow with a step that never finished', () =>
    property(
      'workflow_completes',
      (w) => w.acknowledged,
      (s, id) => {
        const step = s.rng.int(1, s.workflows.get(id)!.spec.steps);
        s.effects = s.effects.filter((e) => e.job_or_step_id !== `${id}/${step}` || e.outcome !== 'ok');
        return `lost ${id}`;
      },
    ));

  test.each([
    ['pending', 'unfinished'],
    ['failed', 'failed'],
    ['missing', 'lost'],
  ])('workflow_completes: a workflow reported as %s is %s', (state, category) =>
    property(
      'workflow_completes',
      (w) => w.acknowledged,
      (s, id) => {
        s.history.find((e) => e.op === 'final' && e.id === id)!.data = { state };
        return `${category} ${id}`;
      },
    ),
  );

  test('step_not_rerun: a step that starts again after the next one', () =>
    property(
      'step_not_rerun',
      (w) => w.spec.steps > 1,
      (s, id) => {
        const step = s.rng.int(1, s.workflows.get(id)!.spec.steps - 1);
        const after = stepsOf(s, id, step + 1)[0]!.mono_start + 1;
        s.effects.push(stepEffect(`${id}/${step}`, 9, after, after + 1));
        return `rerun ${id}/${step}`;
      },
    ));

  test('step_not_rerun: on a worker that was cut off in between, it is only a late start', () =>
    property(
      'step_not_rerun',
      (w) => w.spec.steps > 1,
      (s, id) => {
        const step = s.rng.int(1, s.workflows.get(id)!.spec.steps - 1);
        const next = stepsOf(s, id, step + 1)[0]!.mono_start;
        const worker = `cut-off-${id}`;
        cutOff(s, worker, next - 2, next + 5);
        s.effects.push(stepEffect(`${id}/${step}`, 1, next + 6, next + 7, { worker }));
        return `late-start ${id}/${step}`;
      },
    ));

  test('step_not_rerun: a fault that ended before the step first started is no excuse', () =>
    property(
      'step_not_rerun',
      (w) => w.spec.steps > 1,
      (s, id) => {
        const first = stepsOf(s, id, 1)[0]!.mono_start;
        const next = stepsOf(s, id, 2)[0]!.mono_start;
        const worker = `recovered-${id}`;
        cutOff(s, worker, first - 100, first - 50);
        s.effects.push(stepEffect(`${id}/1`, 1, next + 6, next + 7, { worker }));
        return `rerun ${id}/1`;
      },
    ));

  test('activity_runs: a step that completed twice', () =>
    property(
      'activity_runs',
      () => true,
      (s, id) => {
        const step = s.rng.int(1, s.workflows.get(id)!.spec.steps);
        const last = stepsOf(s, id, step).at(-1)!.mono_end!;
        s.effects.push(stepEffect(`${id}/${step}`, 9, last + 1, last + 2));
        return `duplicate ${id}/${step}`;
      },
    ));

  test('workflow_dedup: a second execution of one workflow ID', () =>
    property(
      'workflow_dedup',
      (w) => w.starts > 1,
      (s, id) => {
        const at = lastEnd(s) + 1;
        s.effects.push(stepEffect(`${id}/1`, 1, at, at + 1, { data: { execution: 'run-2' } }));
        return `second-execution ${id}`;
      },
    ));
});

test('a second execution is a deduplication problem, not a rerun or a duplicate', async () => {
  await fc.assert(
    fc.property(anyWorkflows, (s) => {
      for (const [id, w] of s.workflows) {
        if (!w.ran) continue;
        const at = lastEnd(s) + 1;
        s.effects.push(stepEffect(`${id}/1`, 1, at, at + 1, { data: { execution: 'run-2' } }));
      }
      expect(check('step_not_rerun', s).anomalies).toEqual([]);
      expect(check('activity_runs', s).anomalies).toEqual([]);
    }),
    runs,
  );
});

test('a fault that was never undone keeps its worker cut off, a kill does not', () => {
  const fault = (type: string) =>
    indexRun(
      [event('fault', 'invoke', 'fault-1', 100, { type, action: 'apply', targets: ['worker-1'] })],
      [],
    );
  expect(fault('pause').cutOff('worker-1', 500, 600)).toBe(true);
  expect(fault('pause').cutOff('worker-1', 50, 60)).toBe(false);
  expect(fault('pause').cutOff('worker-2', 500, 600)).toBe(false);
  expect(fault('kill').cutOff('worker-1', 500, 600)).toBe(false);
});
