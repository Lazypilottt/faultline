import type { EffectRow, HistoryEvent } from '@faultline/protocol';
import type { RunData } from './data.ts';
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
  /** at_most_n_runs, activity_runs: completions allowed per job or step. */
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

export const histogram = (values: Iterable<number>) => {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
};

export function percentiles(values: readonly number[]): Record<string, number> {
  if (values.length === 0) return {};
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!);
  return { min: at(0), p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}
