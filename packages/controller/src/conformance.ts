import {
  agentActions,
  type EffectRow,
  type HistoryEvent,
  type JobSpec,
  type WorkflowSpec,
} from '@faultline/protocol';
import type { RunResult } from './run.ts';

/** Clocks and timers are not exact. A delayed job may appear to start this much early. */
const toleranceUs = 100_000;

const groupBy = <T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> => {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = out.get(k);
    if (group) group.push(item);
    else out.set(k, [item]);
  }
  return out;
};

/**
 * Does an adapter tell the truth? This looks at a run without faults, where a
 * correct system must do everything exactly as asked. Any problem found here is
 * the adapter's until shown otherwise, and would poison the checkers' results.
 */
export function conformanceProblems(result: Pick<RunResult, 'meta' | 'history' | 'ledger'>): string[] {
  const { meta, history } = result;
  const problems: string[] = [];
  const examples = (what: string, ids: readonly string[]) => {
    if (ids.length > 0) problems.push(`${what}: ${ids.length} (for example ${ids.slice(0, 3).join(', ')})`);
  };

  if (!meta.drained) problems.push('the system did not finish its work');
  problems.push(...meta.problems.map((p) => `harness problem: ${p}`));

  const requests = history.filter((e) => e.op === 'enqueue' || e.op === 'start_workflow');
  const specs = new Map<string, JobSpec | WorkflowSpec>();
  const accepted = new Map<string, HistoryEvent>();
  for (const [id, events] of groupBy(requests, (e) => e.id)) {
    const invokes = events.filter((e) => e.phase === 'invoke');
    if (invokes.length * 2 !== events.length) problems.push(`${id}: a request without an outcome`);
    specs.set(id, invokes[0]?.data?.spec as JobSpec | WorkflowSpec);
    const ok = events.find((e) => e.phase === 'ok' && e.data?.deduplicated !== true);
    if (ok) accepted.set(id, invokes[0]!);
    const bad = events.find((e) => e.phase === 'fail' || e.phase === 'info');
    if (bad) problems.push(`${id}: request failed without any fault: ${String(bad.data?.error)}`);
  }
  if (specs.size === 0) problems.push('nothing was requested');

  const finals = new Map(history.filter((e) => e.op === 'final').map((e) => [e.id, String(e.data?.state)]));
  const effects = result.ledger.filter((r): r is EffectRow => r.type === 'effect');
  const byItem = groupBy(effects, (e) => e.job_or_step_id);

  // Several jobs may share a deduplication key, and one of them has to complete. Some
  // systems let a later job replace an earlier one that has started already. What is
  // left of the earlier one then says nothing about the adapter.
  const completedKeys = new Set<string>();
  for (const [id, spec] of specs) {
    if ('dedupKey' in spec && spec.dedupKey && byItem.get(id)?.some((e) => e.outcome === 'ok'))
      completedKeys.add(spec.dedupKey);
  }
  const replaced = (id: string) => {
    const spec = specs.get(id)!;
    return (
      'dedupKey' in spec &&
      !!spec.dedupKey &&
      completedKeys.has(spec.dedupKey) &&
      !byItem.get(id)?.some((e) => e.outcome === 'ok')
    );
  };

  const missing: string[] = [];
  const wrongCalls: string[] = [];
  const notCompleted: string[] = [];
  const wrongAttempts: string[] = [];
  const early: string[] = [];
  for (const [id, invoke] of accepted) {
    const spec = specs.get(id)!;
    if (replaced(id)) continue;
    const doomed = 'failFirst' in spec && spec.failFirst >= spec.maxAttempts;
    if (finals.get(id) !== (doomed ? 'failed' : 'completed'))
      notCompleted.push(`${id}=${finals.get(id) ?? 'not reported'}`);
    if ('steps' in spec) {
      for (let step = 1; step <= spec.steps; step++) {
        if (!byItem.get(`${id}/${step}`)?.some((e) => e.outcome === 'ok')) missing.push(`${id}/${step}`);
      }
      for (const action of spec.agent ? agentActions : []) {
        const calls = byItem.get(`${id}/${action}`)?.length ?? 0;
        if (calls !== 1) wrongCalls.push(`${id}/${action}=${calls}`);
      }
      continue;
    }
    const runs = byItem.get(id) ?? [];
    if (runs.length === 0) {
      missing.push(id);
      continue;
    }
    const seen = runs.map((r) => `${r.attempt}:${r.outcome}`).join(' ');
    const expected = Array.from(
      { length: Math.min(spec.failFirst + 1, spec.maxAttempts) },
      (_, i) => `${i + 1}:${i < spec.failFirst ? 'error' : 'ok'}`,
    ).join(' ');
    if (seen !== expected) wrongAttempts.push(`${id} ran "${seen}", expected "${expected}"`);
    if (spec.delayMs && runs[0]!.mono_start < invoke.mono + spec.delayMs * 1000 - toleranceUs) early.push(id);
  }
  examples('accepted work with no effect', missing);
  examples('accepted work in the wrong final state', notCompleted);
  examples('calls to the mock APIs that were not made exactly once', wrongCalls);
  examples('wrong attempts', wrongAttempts);
  examples('delayed jobs that started early', early);

  const known = (id: string) => specs.has(id) || specs.has(id.slice(0, id.lastIndexOf('/')));
  examples(
    'effects for unknown IDs',
    [...byItem.keys()].filter((id) => !known(id)),
  );
  const completions = new Set(effects.filter((e) => e.outcome === 'ok').map((e) => e.job_or_step_id));
  examples(
    'completions in the history without an effect',
    history
      .filter((e) => e.op === 'complete' || e.op === 'step')
      .map((e) => e.id)
      .filter((id) => !completions.has(id)),
  );
  const busy = new Set(effects.map((e) => e.worker));
  examples(
    'workers that did nothing',
    meta.nodes.filter((n) => n.role === 'worker' && !busy.has(n.name)).map((n) => n.name),
  );
  return problems;
}
