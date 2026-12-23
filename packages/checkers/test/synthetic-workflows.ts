import {
  Rng,
  type EffectRow,
  type FinalState,
  type HistoryEvent,
  type WorkflowSpec,
} from '@faultline/protocol';
import * as fc from 'fast-check';
import { effect, event } from './synthetic.ts';

/**
 * Builds the history a correct workflow engine would leave behind: steps in
 * order, crashed and failed attempts before a step moves on, workflows started
 * twice under one ID, start requests with unknown outcomes, and cut-off workers.
 */
export interface SyntheticWorkflows {
  history: HistoryEvent[];
  effects: EffectRow[];
  workflows: Map<string, { spec: WorkflowSpec; acknowledged: boolean; ran: boolean; starts: number }>;
  rng: Rng;
}

const ms = 1000;

export const stepEffect = (id: string, attempt: number, start: number, end: number | null, more = {}) =>
  effect(id, attempt, start, end, { kind: 'step', data: { execution: 'run-1' }, ...more });

export function correctWorkflows(seed: number, count: number): SyntheticWorkflows {
  const rng = new Rng(seed, 'synthetic-workflows');
  const out: SyntheticWorkflows = { history: [], effects: [], workflows: new Map(), rng };
  const finals: [string, FinalState][] = [];
  let end = 0;
  for (let i = 0; i < count; i++) {
    const id = `wf-${i}`;
    const starts = rng.chance(0.3) ? 2 : 1;
    const spec: WorkflowSpec = {
      id,
      steps: rng.int(1, 5),
      stepDurationMs: rng.int(1, 200),
      startTwice: starts === 2,
    };
    const sent = i * 50 * ms;
    let acknowledged = false;
    let taken = false;
    for (let n = 0; n < starts; n++) {
      const answer = rng.pick(['ok', 'ok', 'ok', 'fail', 'info'] as const);
      if (answer === 'ok') acknowledged = true;
      if (answer === 'ok' || (answer === 'info' && rng.chance(0.5))) taken = true;
      out.history.push(event('start_workflow', 'invoke', id, sent + n * 2 * ms, { spec }));
      out.history.push(event('start_workflow', answer, id, sent + (n * 2 + 1) * ms));
    }
    out.workflows.set(id, { spec, acknowledged, ran: taken, starts });
    let now = sent + 10 * ms;
    for (let step = 1; taken && step <= spec.steps; step++) {
      for (let attempt = 1; ; attempt++) {
        now += rng.int(1, 5) * ms;
        const start = now;
        now += spec.stepDurationMs * ms;
        const worker = `worker-${rng.int(1, 3)}`;
        const outcome = rng.pick(['ok', 'ok', 'ok', 'error', null] as const);
        out.effects.push(stepEffect(`${id}/${step}`, attempt, start, outcome && now, { worker, outcome }));
        if (outcome === 'ok') break;
      }
    }
    end = Math.max(end, now);
    finals.push([id, taken ? 'completed' : 'missing']);
  }
  for (const [id, state] of finals) out.history.push(event('final', 'ok', id, end + 1, { state }));
  return out;
}

/** Cut a worker off for a stretch of time, the way the nemesis records it. */
export function cutOff(s: SyntheticWorkflows, worker: string, from: number, to: number): void {
  const id = `fault-${s.history.length}`;
  const data = { type: s.rng.pick(['pause', 'partition']), targets: [worker] };
  s.history.push(event('fault', 'invoke', id, from, { ...data, action: 'apply' }));
  s.history.push(event('fault', 'ok', id, from + 1, { ...data, action: 'apply' }));
  s.history.push(event('fault', 'invoke', id, to - 1, { ...data, action: 'undo' }));
  s.history.push(event('fault', 'ok', id, to, { ...data, action: 'undo' }));
}

export const anyWorkflows = fc
  .record({ seed: fc.nat(), count: fc.integer({ min: 1, max: 12 }) })
  .map(({ seed, count }) => correctWorkflows(seed, count))
  .map((s) => Object.assign(s, { toString: () => `run with ${s.workflows.size} workflows` }));
