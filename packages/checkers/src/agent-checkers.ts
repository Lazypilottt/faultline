import { agentActions, type AgentAction, type EffectRow } from '@faultline/protocol';
import { histogram, type Anomaly, type Checker } from './check.ts';
import type { RunData, WorkflowRecord } from './data.ts';

const amount = (e: EffectRow, field: string) => (typeof e.data?.[field] === 'number' ? e.data[field] : 0);

/** What the calls after the first one cost. */
const wasted = (calls: readonly EffectRow[], field: string) =>
  calls.slice(1).reduce((sum, e) => sum + amount(e, field), 0);

/** How many times a kill hit a worker. */
function crashesIn(run: RunData): number {
  const workers = new Set(run.workflows.flatMap((w) => [...w.steps.values()].flat()).map((e) => e.worker));
  return run.history
    .filter(
      (e) => e.op === 'fault' && e.phase === 'ok' && e.data?.type === 'kill' && e.data.action === 'apply',
    )
    .flatMap((e) => e.data!.targets as string[])
    .filter((target) => workers.has(target)).length;
}

/** The step that made these calls. In the naive style there is only one. */
const stepsAround = (w: WorkflowRecord, action: AgentAction) =>
  w.steps.get(w.spec.steps === 1 ? 1 : agentActions.indexOf(action) + 1) ?? [];

/** Money is spent when a call arrives, whatever becomes of the caller, so interrupted calls count too. */
export const llmCallsOnce: Checker = (run) => {
  const calls = run.workflows.flatMap((w) =>
    [...w.calls].filter(([action]) => action !== 'charge').map(([action, made]) => ({ w, action, made })),
  );
  const repeated = calls.filter(({ made }) => made.length > 1);
  return {
    property: 'llm_calls_once',
    checked: calls.length,
    anomalies: repeated.map(({ w, action, made }): Anomaly => ({
      category: 'paid-again',
      ids: [`${w.spec.id}/${action}`],
      summary: `${w.spec.id} paid for its "${action}" call ${made.length} times`,
      evidence: [...stepsAround(w, action), ...made],
    })),
    stats: {
      callsPerAction: histogram(calls.map((c) => c.made.length)),
      crashes: crashesIn(run),
      repeatedCalls: repeated.reduce((sum, { made }) => sum + made.length - 1, 0),
      totalMicroUsd: calls.flatMap((c) => c.made).reduce((sum, e) => sum + amount(e, 'costMicroUsd'), 0),
      wastedMicroUsd: calls.reduce((sum, { made }) => sum + wasted(made, 'costMicroUsd'), 0),
    },
  };
};

export const chargedOnce: Checker = (run) => {
  const agents = run.workflows.filter((w) => w.spec.agent);
  const charges = agents.map((w) => ({ w, made: w.calls.get('charge') ?? [] }));
  const repeated = charges.filter(({ made }) => made.length > 1);
  return {
    property: 'charged_once',
    checked: agents.length,
    anomalies: repeated.map(({ w, made }): Anomaly => ({
      category: 'charged-again',
      ids: [w.spec.id],
      summary: `${w.spec.id} charged its customer ${made.length} times for ${w.spec.agent!.order}`,
      evidence: [...stepsAround(w, 'charge'), ...made],
    })),
    stats: {
      chargesPerRun: histogram(charges.map((c) => c.made.length)),
      crashes: crashesIn(run),
      extraCharges: repeated.reduce((sum, { made }) => sum + made.length - 1, 0),
      totalCents: charges.flatMap((c) => c.made).reduce((sum, e) => sum + amount(e, 'amountCents'), 0),
      extraCents: charges.reduce((sum, { made }) => sum + wasted(made, 'amountCents'), 0),
    },
  };
};
