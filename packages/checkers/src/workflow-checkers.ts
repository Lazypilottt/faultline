import type { EffectRow } from '@faultline/protocol';
import { histogram, type Anomaly, type Checker, type Evidence } from './check.ts';
import { groupBy, type WorkflowRecord } from './data.ts';

const requestEvidence = (w: WorkflowRecord): Evidence[] =>
  w.requests.flatMap((r) => [r.invoke, ...(r.outcome ? [r.outcome] : [])]);
const done = (effects: readonly EffectRow[]) => effects.filter((e) => e.outcome === 'ok');

/** The engine's own ID for one execution of a workflow. Adapters attach it to every step. */
const executionOf = (e: EffectRow) => (typeof e.data?.execution === 'string' ? e.data.execution : '');

export const workflowCompletes: Checker = (run) => {
  const taken = run.workflows.filter((w) => w.acknowledged);
  const outcomes: Record<string, number> = {};
  const anomalies: Anomaly[] = [];
  for (const w of taken) {
    const { id } = w.spec;
    const missing = [...w.steps].filter(([, effects]) => done(effects).length === 0).map(([step]) => step);
    let outcome = 'lost';
    if (w.final === 'pending') outcome = 'unfinished';
    else if (w.final === 'failed') outcome = 'failed';
    else if (w.final === 'completed' && missing.length === 0) outcome = 'completed';
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    if (outcome === 'completed') continue;
    anomalies.push({
      category: outcome,
      ids: [id],
      summary:
        `${id} was acknowledged and is reported as ${w.final}` +
        (missing.length > 0 ? `, but step ${missing.join(', ')} never completed` : ''),
      evidence: [
        ...requestEvidence(w),
        ...[...w.steps.values()].flat(),
        ...run.history.filter((e) => e.op === 'final' && e.id === id),
      ],
    });
  }
  return { property: 'workflow_completes', checked: taken.length, anomalies, stats: { outcomes } };
};

/**
 * Steps run in order, so the start of a later step proves that the engine knew
 * the earlier one was done. A start of the earlier step after that is a rerun.
 */
export const stepNotRerun: Checker = (run) => {
  const anomalies: Anomaly[] = [];
  let checked = 0;
  for (const w of run.workflows) {
    const stepOf = (e: EffectRow) => Number(e.job_or_step_id.slice(w.spec.id.length + 1));
    for (const effects of groupBy([...w.steps.values()].flat(), executionOf).values()) {
      for (const own of groupBy(effects, (e) => e.job_or_step_id).values()) {
        checked++;
        const first = own.reduce((a, b) => (b.mono_start < a.mono_start ? b : a));
        const passed = effects.filter((e) => stepOf(e) > stepOf(first));
        if (passed.length === 0) continue;
        const next = passed.reduce((a, b) => (b.mono_start < a.mono_start ? b : a));
        for (const again of own.filter((e) => e.mono_start > next.mono_start)) {
          // A worker that was cut off may have been given the step before the engine moved
          // on, and only got round to starting it now. That is a late start, not a rerun.
          const late = run.cutOff(again.worker, first.mono_start, again.mono_start);
          anomalies.push({
            category: late ? 'late-start' : 'rerun',
            ids: [again.job_or_step_id],
            summary:
              `${again.job_or_step_id} started again on ${again.worker} ` +
              `${Math.round((again.mono_start - next.mono_start) / 1000)} ms after ${next.job_or_step_id} had started`,
            evidence: [...own, next],
          });
        }
      }
    }
  }
  return { property: 'step_not_rerun', checked, anomalies, stats: {} };
};

export const activityRuns: Checker = (run, { n }) => {
  const steps = run.workflows.flatMap((w) =>
    [...w.steps.values()].flatMap((effects) => [...groupBy(effects, executionOf).values()]),
  );
  const anomalies = steps
    .filter((effects) => done(effects).length > n)
    .map((effects): Anomaly => ({
      category: 'duplicate',
      ids: [effects[0]!.job_or_step_id],
      summary:
        `${effects[0]!.job_or_step_id} completed ${done(effects).length} times, on ` +
        [...new Set(done(effects).map((e) => e.worker))].join(', '),
      evidence: effects,
    }));
  return {
    property: 'activity_runs',
    checked: steps.length,
    anomalies,
    stats: {
      completionsPerStep: histogram(steps.map((s) => done(s).length)),
      executionsPerStep: histogram(steps.map((s) => s.length)),
    },
  };
};

export const workflowDedup: Checker = (run) => {
  const twice = run.workflows.filter((w) => w.requests.length > 1);
  const anomalies: Anomaly[] = [];
  for (const w of twice) {
    const effects = [...w.steps.values()].flat();
    const executions = new Set(effects.map(executionOf));
    if (executions.size < 2) continue;
    anomalies.push({
      category: 'second-execution',
      ids: [w.spec.id],
      summary: `${w.spec.id} was started ${w.requests.length} times and ran as ${executions.size} executions`,
      evidence: [...requestEvidence(w), ...effects],
    });
  }
  return { property: 'workflow_dedup', checked: twice.length, anomalies, stats: {} };
};
