import type { EffectRow, HistoryEvent, JobSpec } from '@faultline/protocol';
import { expect, test } from 'vitest';
import { conformanceProblems } from '../src/conformance.ts';
import type { RunMeta } from '../src/run.ts';

/** A clean run of three jobs: plain, delayed, and failing once. */
function cleanRun() {
  const jobs: JobSpec[] = [
    { id: 'a', durationMs: 10, maxAttempts: 1, failFirst: 0 },
    { id: 'b', durationMs: 10, maxAttempts: 1, failFirst: 0, delayMs: 1000 },
    { id: 'c', durationMs: 10, maxAttempts: 2, failFirst: 1 },
  ];
  const event = (op: HistoryEvent['op'], phase: HistoryEvent['phase'], id: string, data = {}, mono = 0) =>
    ({ op, phase, id, data, mono, wall: 0, node: 'control' }) satisfies HistoryEvent;
  const effect = (id: string, attempt: number, outcome: EffectRow['outcome'], mono: number): EffectRow => ({
    type: 'effect',
    effect_id: `${id}${attempt}`,
    job_or_step_id: id,
    kind: 'job',
    worker: 'worker-1',
    started_at: 0,
    finished_at: 1,
    attempt,
    payload_hash: '',
    outcome,
    mono_start: mono,
    mono_end: mono + 1,
    data: null,
  });
  return {
    meta: {
      drained: true,
      problems: [],
      nodes: [{ name: 'worker-1', role: 'worker' }],
    } as unknown as RunMeta,
    history: jobs.flatMap((spec) => [
      event('enqueue', 'invoke', spec.id, { spec }),
      event('enqueue', 'ok', spec.id),
      event('complete', 'ok', spec.id),
      event('final', 'ok', spec.id, { state: 'completed' }),
    ]),
    ledger: [
      effect('a', 1, 'ok', 5),
      effect('b', 1, 'ok', 1_000_500),
      effect('c', 1, 'error', 5),
      effect('c', 2, 'ok', 9),
    ],
  };
}

test('a truthful run has no problems', () => {
  expect(conformanceProblems(cleanRun())).toEqual([]);
});

type Run = ReturnType<typeof cleanRun>;
const lies: [string, (r: Run) => void, string][] = [
  ['an accepted job never ran', (r) => r.ledger.shift(), 'no effect'],
  ['a delay was ignored', (r) => (r.ledger[1]!.mono_start = 10), 'started early'],
  ['an attempt number is wrong', (r) => (r.ledger[3]!.attempt = 1), 'wrong attempts'],
  ['a planned failure did not happen', (r) => r.ledger.splice(2, 1), 'wrong attempts'],
  ['an effect belongs to nobody', (r) => (r.ledger[0]!.job_or_step_id = 'ghost'), 'unknown IDs'],
  ['a request has no outcome', (r) => r.history.splice(1, 1), 'without an outcome'],
  ['a request failed', (r) => (r.history[1]!.phase = 'info'), 'failed without any fault'],
  ['a final state is missing', (r) => r.history.splice(3, 1), 'not reported'],
  ['the run did not drain', (r) => (r.meta.drained = false), 'did not finish'],
  ['a worker was idle', (r) => r.meta.nodes.push({ name: 'worker-2', role: 'worker' }), 'did nothing'],
];
test.each(lies)('it notices when %s', (_, tell, message) => {
  const run = cleanRun();
  tell(run);
  expect(conformanceProblems(run).join('\n')).toContain(message);
});
