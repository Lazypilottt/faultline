import type { EffectRow, HistoryEvent, LedgerRow } from '@faultline/protocol';
import { groupBy, indexRun, type JobRecord } from './data.ts';

/** What a team expects of its own code. CI mode checks this in place of documented guarantees. */
export interface Expectations {
  /** By the name of the effect: how often each accepted job has to make it, and how often it may. */
  effects: Record<string, { atLeast: number; atMost?: number | undefined }>;
}

export interface ExpectationResult {
  /** What was expected, as a sentence. */
  expected: string;
  ok: boolean;
  /** How many jobs broke it. */
  broken: number;
  /** A few of them, with what happened to them. */
  examples: string[];
}

export interface ExpectationReport {
  accepted: number;
  /** Requests that got an error or no answer. These may or may not run, so only `atMost` applies. */
  unconfirmed: number;
  refused: number;
  results: ExpectationResult[];
  /** Hints about the setup, such as an effect that no expectation mentions. */
  notes: string[];
}

const maxExamples = 5;
const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

export function checkExpectations(
  history: readonly HistoryEvent[],
  ledger: readonly LedgerRow[],
  expectations: Expectations,
): ExpectationReport {
  const run = indexRun(history, ledger);
  const begin = history.find((e) => e.op === 'marker' && e.id === 'workload')?.mono ?? 0;
  const at = (mono: number) => `${((mono - begin) / 1e6).toFixed(1)} s`;
  const byId = groupBy(run.effects, (e) => e.job_or_step_id);
  const effectsOf = (job: JobRecord, name: string) => byId.get(`${job.spec.id}/${name}`) ?? [];
  const accepted = run.jobs.filter((j) => j.acknowledged);

  /** The first fault that took hold of this worker between two moments. */
  const faultOn = (worker: string, from: number, to: number) =>
    history.find(
      (e) =>
        e.op === 'fault' &&
        e.phase === 'ok' &&
        e.data?.action === 'apply' &&
        (e.data.targets as string[]).includes(worker) &&
        from <= e.mono &&
        e.mono <= to,
    );
  const story = (made: EffectRow[]) => {
    const list = made.map((e) => `${at(e.mono_start)} by ${e.worker}`).join(', ');
    const [first, second] = made;
    const fault = first && second && faultOn(first.worker, first.mono_start, second.mono_start);
    const why = fault ? ` (${first.worker} got a ${String(fault.data!.type)} at ${at(fault.mono)})` : '';
    return `made ${times(made.length)}: ${list}${why}`;
  };

  const results: ExpectationResult[] = [];
  const expect = (expected: string, broken: JobRecord[], describe: (job: JobRecord) => string) =>
    results.push({
      expected,
      ok: broken.length === 0,
      broken: broken.length,
      examples: broken.slice(0, maxExamples).map((job) => `${job.spec.id} ${describe(job)}`),
    });

  expect(
    'every accepted job ends as completed',
    accepted.filter((j) => j.final !== 'completed' && j.final !== 'unknown'),
    (j) =>
      ({
        failed: 'was reported as failed',
        pending: 'was still not finished when the time to drain was over',
        missing: 'was accepted, but the producer no longer knows it',
      })[j.final as 'failed' | 'pending' | 'missing'],
  );
  for (const [name, { atLeast, atMost }] of Object.entries(expectations.effects)) {
    if (atLeast > 0) {
      expect(
        `every accepted job makes "${name}" at least ${times(atLeast)}`,
        accepted.filter((j) => effectsOf(j, name).length < atLeast),
        (j) => {
          const made = effectsOf(j, name);
          const before = `was accepted at ${at(j.request.outcome!.mono)} and ended as ${j.final}`;
          return `${before}, but "${name}" was ${made.length === 0 ? 'never made' : story(made)}`;
        },
      );
    }
    if (atMost !== undefined) {
      expect(
        `no job makes "${name}" more than ${times(atMost)}`,
        run.jobs.filter((j) => effectsOf(j, name).length > atMost),
        (j) => `"${name}" was ${story(effectsOf(j, name))}`,
      );
    }
  }

  const notes: string[] = [];
  const seen = new Set(run.effects.map((e) => e.job_or_step_id.slice(e.job_or_step_id.lastIndexOf('/') + 1)));
  for (const name of Object.keys(expectations.effects)) {
    if (!seen.has(name)) notes.push(`no worker ever sent a request to /${name}/<id>`);
  }
  for (const name of seen) {
    if (!(name in expectations.effects))
      notes.push(`"${name}" was requested, but no expectation mentions it`);
  }
  const known = new Set(run.jobs.map((j) => j.spec.id));
  const strange = run.effects.find(
    (e) => !known.has(e.job_or_step_id.slice(0, e.job_or_step_id.lastIndexOf('/'))),
  );
  if (strange) notes.push(`"${strange.job_or_step_id}" was requested, but no job has that ID`);

  const outcome = (phase: string | undefined) => run.jobs.filter((j) => j.request.outcome?.phase === phase);
  return {
    accepted: accepted.length,
    unconfirmed: outcome('info').length + outcome(undefined).length,
    refused: outcome('fail').length,
    results,
    notes,
  };
}
