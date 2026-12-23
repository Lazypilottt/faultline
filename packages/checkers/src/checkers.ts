import type { EffectRow, HistoryEvent } from '@faultline/protocol';
import { groupBy, type JobRecord, type RunData } from './data.ts';
import type { Property } from './properties.ts';

export type Evidence = HistoryEvent | EffectRow;

export interface Anomaly {
  /** Splits one property into kinds that mean different things, such as `lost` and `unfinished`. */
  category: string;
  ids: string[];
  summary: string;
  evidence: Evidence[];
}

export interface CheckResult {
  property: Property;
  /** How many items were judged. Zero means the run says nothing about this property. */
  checked: number;
  anomalies: Anomaly[];
  /** Measured whether or not anything is wrong. */
  stats: Record<string, number | Record<string, number>>;
}

export interface CheckParams {
  /** at_most_n_runs: completions allowed per job. */
  n: number;
  /**
   * retry_bound: what to hold against the maximum.
   * - `attempts`: attempt numbers the system itself handed out. A worker that is
   *   cut off can fail a job without the system ever hearing of it. The system
   *   then repeats that attempt under its old number, which is not one too many.
   * - `errors`: every execution that ended in an error, heard of or not.
   * - `executions`: every execution, crashed ones included.
   */
  count: 'attempts' | 'errors' | 'executions';
  /** retry_bound: attempts the docs allow beyond the configured maximum. */
  extra: number;
  /** no_early_start: how much early is still on time. Covers timer rounding. */
  toleranceMs: number;
  /** dedup_key_suppresses: does the key block only while the first job is unfinished, or for good? */
  window: 'unfinished' | 'forever';
}

export const defaultParams: CheckParams = {
  n: 1,
  count: 'errors',
  extra: 0,
  toleranceMs: 100,
  window: 'unfinished',
};

export type Checker = (run: RunData, params: CheckParams) => CheckResult;

const succeeded = (job: JobRecord) => job.effects.filter((e) => e.outcome === 'ok');
const histogram = (values: Iterable<number>) => {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
};
const requestEvidence = (job: JobRecord): Evidence[] => [
  job.request.invoke,
  ...(job.request.outcome ? [job.request.outcome] : []),
];
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

export function percentiles(values: readonly number[]): Record<string, number> {
  if (values.length === 0) return {};
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!);
  return { min: at(0), p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

const lostWork: Checker = (run) => {
  const anomalies: Anomaly[] = [];
  const states: Record<string, number> = {};
  let checked = 0;
  // Jobs that share a deduplication key stand or fall together: running one of them is enough.
  const groups = groupBy(run.jobs, (j) => (j.spec.dedupKey ? `key:${j.spec.dedupKey}` : `id:${j.spec.id}`));
  for (const group of groups.values()) {
    const taken = group.filter((j) => j.acknowledged);
    if (taken.length === 0) continue;
    checked++;
    if (group.some((j) => succeeded(j).length > 0)) {
      states.completed = (states.completed ?? 0) + 1;
      continue;
    }
    // This includes jobs whose own request got no answer: others may have been collapsed into them.
    const finals = new Set(group.map((j) => j.final));
    // The system says so itself, so an operator can see and retry it. That is not a loss.
    if (finals.has('failed')) {
      states.failed = (states.failed ?? 0) + 1;
      continue;
    }
    const unfinished = finals.has('pending');
    const category = unfinished ? 'unfinished' : 'lost';
    states[category] = (states[category] ?? 0) + 1;
    const ids = taken.map((j) => j.spec.id);
    const started = taken.flatMap((j) => j.effects);
    anomalies.push({
      category,
      ids,
      summary:
        `${ids.join(', ')} was acknowledged but never completed` +
        `${started.length > 0 ? ` (${plural(started.length, 'execution')} started)` : ' or even started'}; ` +
        `the system reports it as ${[...finals].join('/')}`,
      evidence: [
        ...taken.flatMap(requestEvidence),
        ...started,
        ...run.history.filter((e) => e.op === 'final' && ids.includes(e.id)),
      ],
    });
  }
  return { property: 'no_lost_work', checked, anomalies, stats: { outcomes: states } };
};

const duplicates: Checker = (run, { n }) => {
  const ran = run.jobs.filter((j) => j.effects.length > 0);
  const anomalies = ran
    .filter((j) => succeeded(j).length > n)
    .map((j): Anomaly => {
      const done = succeeded(j);
      return {
        category: 'duplicate',
        ids: [j.spec.id],
        summary: `${j.spec.id} completed ${done.length} times, on ${[...new Set(done.map((e) => e.worker))].join(', ')}`,
        evidence: [...requestEvidence(j), ...j.effects],
      };
    });
  return {
    property: 'at_most_n_runs',
    checked: ran.length,
    anomalies,
    stats: {
      completionsPerJob: histogram(ran.map((j) => succeeded(j).length)),
      executionsPerJob: histogram(ran.map((j) => j.effects.length)),
    },
  };
};

/**
 * Sweep over start and end times. An execution that never finished has no known
 * end, so it is left out: that can hide an overlap but never invent one.
 */
const concurrency: Checker = (run) => {
  const limit = run.concurrencyLimit;
  const result: CheckResult = { property: 'concurrency_limit', checked: 0, anomalies: [], stats: {} };
  if (limit === undefined) return result;
  const intervals = run.effects.filter((e) => e.kind === 'job' && e.mono_end !== null);
  const points = intervals
    .flatMap((e) => [
      { at: e.mono_start, delta: 1, e },
      { at: e.mono_end!, delta: -1, e },
    ])
    // An end and a start in the same microsecond are not an overlap.
    .sort((a, b) => a.at - b.at || a.delta - b.delta);
  const active = new Set<EffectRow>();
  let peak = 0;
  let worst: EffectRow[] = [];
  const close = () => {
    if (worst.length === 0) return;
    result.anomalies.push({
      category: 'over-limit',
      ids: [...new Set(worst.map((e) => e.job_or_step_id))].sort(),
      summary: `${worst.length} jobs ran at once with a limit of ${limit}`,
      evidence: worst,
    });
    worst = [];
  };
  for (const { delta, e } of points) {
    if (delta === 1) active.add(e);
    else active.delete(e);
    peak = Math.max(peak, active.size);
    // One anomaly for each stretch of time above the limit, showing its worst moment.
    if (active.size > limit && active.size > worst.length) worst = [...active];
    if (active.size <= limit) close();
  }
  close();
  result.checked = intervals.length;
  result.stats = { limit, peak };
  return result;
};

const retryBound: Checker = (run, { count, extra }) => {
  const ran = run.jobs.filter((j) => j.effects.length > 0);
  const errors = (j: JobRecord) => j.effects.filter((e) => e.outcome === 'error').length;
  const counted = (j: JobRecord) => {
    switch (count) {
      case 'attempts':
        return new Set(j.effects.map((e) => e.attempt)).size;
      case 'errors':
        return errors(j);
      case 'executions':
        return j.effects.length;
    }
  };
  const anomalies = ran
    .filter((j) => counted(j) > j.spec.maxAttempts + extra)
    .map((j): Anomaly => ({
      category: 'too-many-attempts',
      ids: [j.spec.id],
      summary: `${j.spec.id} was attempted ${counted(j)} times with a maximum of ${j.spec.maxAttempts}`,
      evidence: [...requestEvidence(j), ...j.effects],
    }));
  // The opposite: the system gave up although the job had attempts left. Crashes can use attempts up.
  const gaveUpEarly = run.jobs.filter(
    // A job that was collapsed into another one reports that one's state, so leave those out.
    (j) => j.final === 'failed' && !j.spec.dedupKey && errors(j) < j.spec.maxAttempts,
  ).length;
  return {
    property: 'retry_bound',
    checked: ran.length,
    anomalies,
    stats: { failedAttemptsPerJob: histogram(ran.map(errors)), failedWithAttemptsLeft: gaveUpEarly },
  };
};

const earlyStart: Checker = (run, { toleranceMs }) => {
  const delayed = run.jobs.filter((j) => j.spec.delayMs !== undefined && j.effects.length > 0);
  // The delay counts from some moment after the request was sent, so this is the earliest it can end.
  const dueUs = (j: JobRecord) => j.request.invoke.mono + j.spec.delayMs! * 1000;
  const lateMs = (j: JobRecord) => (j.effects[0]!.mono_start - dueUs(j)) / 1000;
  const anomalies = delayed
    .filter((j) => lateMs(j) < -toleranceMs)
    .map((j): Anomaly => ({
      category: 'early',
      ids: [j.spec.id],
      summary: `${j.spec.id} started ${Math.round(-lateMs(j))} ms before its scheduled time`,
      evidence: [...requestEvidence(j), j.effects[0]!],
    }));
  return {
    property: 'no_early_start',
    checked: delayed.length,
    anomalies,
    stats: { latenessMs: percentiles(delayed.map(lateMs)) },
  };
};

const dedup: Checker = (run, { window }) => {
  const groups = [
    ...groupBy(
      run.jobs.filter((j) => j.spec.dedupKey),
      (j) => j.spec.dedupKey!,
    ),
  ].filter(([, jobs]) => jobs.length > 1);
  const anomalies: Anomaly[] = [];
  let laterRuns = 0;
  for (const [key, jobs] of groups) {
    const ran = jobs
      .filter((j) => succeeded(j).length > 0)
      .sort((a, b) => a.request.invoke.mono - b.request.invoke.mono);
    if (ran.length < 2) continue;
    // The key certainly applied if the second request began after the first was
    // acknowledged and was answered before the first job finished.
    const inWindow = ran.slice(1).filter((later) =>
      ran.some((first) => {
        if (first === later || !first.acknowledged || !later.acknowledged) return false;
        const after = later.request.invoke.mono > first.request.outcome!.mono;
        const before = later.request.outcome!.mono < Math.min(...succeeded(first).map((e) => e.mono_end!));
        return after && before;
      }),
    );
    const broken = window === 'forever' ? ran.slice(1) : inWindow;
    laterRuns += ran.length - 1 - broken.length;
    if (broken.length === 0) continue;
    anomalies.push({
      category: 'not-suppressed',
      ids: ran.map((j) => j.spec.id),
      summary: `${ran.map((j) => j.spec.id).join(' and ')} share the key ${key} and all ran`,
      evidence: ran.flatMap((j) => [...requestEvidence(j), ...j.effects]),
    });
  }
  return {
    property: 'dedup_key_suppresses',
    checked: groups.length,
    anomalies,
    stats: { ranAgainOutsideWindow: laterRuns },
  };
};

export const checkers: Record<Property, Checker> = {
  no_lost_work: lostWork,
  at_most_n_runs: duplicates,
  concurrency_limit: concurrency,
  retry_bound: retryBound,
  no_early_start: earlyStart,
  dedup_key_suppresses: dedup,
};
