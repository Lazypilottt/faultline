import type { FinalState } from '@faultline/protocol';
import { describe, expect, test } from 'vitest';
import { checkExpectations } from '../src/index.ts';
import { effect, event } from './synthetic.ts';

const s = 1_000_000;
const spec = (id: string) => ({ id, durationMs: 100, maxAttempts: 1, failFirst: 0 });

function job(id: string, at: number, state: FinalState = 'completed', phase: 'ok' | 'info' | 'fail' = 'ok') {
  return [
    event('enqueue', 'invoke', id, at, { spec: spec(id) }),
    event('enqueue', phase, id, at + 1000),
    ...(phase === 'fail' ? [] : [event('final', 'ok', id, 100 * s, { state })]),
  ];
}
const begin = event('marker', 'ok', 'workload', 0, { kind: 'jobs' });
const once = { effects: { email: { atLeast: 1, atMost: 1 } } };
const brokenOf = (report: ReturnType<typeof checkExpectations>) => report.results.map((r) => r.broken);

describe('expectations of a team', () => {
  test('hold when every accepted job makes its effect once', () => {
    const report = checkExpectations(
      [begin, ...job('job-0', s), ...job('job-1', 2 * s)],
      [effect('job-0/email', 1, s, 2 * s), effect('job-1/email', 1, 2 * s, 3 * s)],
      once,
    );
    expect(report).toMatchObject({ accepted: 2, unconfirmed: 0, refused: 0, notes: [] });
    expect(report.results.map((r) => r.ok)).toEqual([true, true, true]);
  });

  test('an effect that was never made is lost, whatever the system says about the job', () => {
    const report = checkExpectations(
      [begin, ...job('job-0', s), ...job('job-1', 2 * s)],
      [effect('job-0/email', 1, s, 2 * s)],
      once,
    );
    expect(brokenOf(report)).toEqual([0, 1, 0]);
    expect(report.results[1]!.examples[0]).toBe(
      'job-1 was accepted at 2.0 s and ended as completed, but "email" was never made',
    );
  });

  test('a repeated effect names the fault that came in between', () => {
    const data = { action: 'apply', type: 'kill', targets: ['worker-1'], durationMs: 1 };
    const report = checkExpectations(
      [begin, ...job('job-0', s), event('fault', 'ok', 'fault-1', 2 * s, data)],
      [effect('job-0/email', 1, s, 3 * s), effect('job-0/email', 2, 12 * s, 13 * s, { worker: 'worker-3' })],
      once,
    );
    expect(brokenOf(report)).toEqual([0, 0, 1]);
    expect(report.results[2]!.examples[0]).toBe(
      'job-0 "email" was made twice: 1.0 s by worker-1, 12.0 s by worker-3 (worker-1 got a kill at 2.0 s)',
    );
  });

  test('a request without an answer may run or not, but not twice', () => {
    const history = [begin, ...job('job-0', s, 'missing', 'info'), ...job('job-1', s, 'completed', 'info')];
    const twice = [effect('job-1/email', 1, s, 2 * s), effect('job-1/email', 2, s, 2 * s)];
    const report = checkExpectations(history, twice, once);
    expect(report).toMatchObject({ accepted: 0, unconfirmed: 2 });
    expect(brokenOf(report)).toEqual([0, 0, 1]);
  });

  test('a refused request owes nothing', () => {
    const report = checkExpectations([begin, ...job('job-0', s, 'missing', 'fail')], [], once);
    expect(report).toMatchObject({ accepted: 0, refused: 1 });
    expect(brokenOf(report)).toEqual([0, 0, 0]);
  });

  test('failed, unfinished and forgotten jobs break the first expectation', () => {
    const states = ['failed', 'pending', 'missing', 'unknown', 'completed'] as const;
    const report = checkExpectations(
      [begin, ...states.flatMap((state, i) => job(`job-${i}`, s, state))],
      states.map((_, i) => effect(`job-${i}/email`, 1, s, 2 * s)),
      once,
    );
    expect(brokenOf(report)).toEqual([3, 0, 0]);
  });

  test('a mistake in a URL is pointed out', () => {
    const report = checkExpectations(
      [begin, ...job('job-0', s)],
      [effect('job-0/emial', 1, s, 2 * s), effect('signup-0/emial', 1, s, 2 * s)],
      once,
    );
    expect(report.notes).toEqual([
      'no worker ever sent a request to /email/<id>',
      '"emial" was requested, but no expectation mentions it',
      '"signup-0/emial" was requested, but no job has that ID',
    ]);
  });

  test('effects can be allowed to repeat, or to be left out', () => {
    const history = [begin, ...job('job-0', s)];
    const twice = [effect('job-0/email', 1, s, 2 * s), effect('job-0/email', 2, s, 2 * s)];
    expect(checkExpectations(history, twice, { effects: { email: { atLeast: 1 } } }).results).toHaveLength(2);
    expect(brokenOf(checkExpectations(history, twice, { effects: { email: { atLeast: 1 } } }))).toEqual([
      0, 0,
    ]);
    expect(
      brokenOf(checkExpectations(history, [], { effects: { email: { atLeast: 0, atMost: 1 } } })),
    ).toEqual([0, 0]);
  });
});
