import {
  agentActions,
  Rng,
  type AgentAction,
  type EffectRow,
  type HistoryEvent,
  type WorkflowSpec,
} from '@faultline/protocol';
import * as fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { check, checkers, defaultParams, indexRun } from '../src/index.ts';
import { effect, event } from './synthetic.ts';
import { stepEffect } from './synthetic-workflows.ts';

interface Agents {
  history: HistoryEvent[];
  effects: EffectRow[];
  specs: Map<string, WorkflowSpec>;
  crashes: number;
  rng: Rng;
}

const ms = 1000;
const costMicroUsd = 700;

const apiCall = (spec: WorkflowSpec, action: AgentAction, attempt: number, at: number) =>
  effect(`${spec.id}/${action}`, attempt, at, at + 5 * ms, {
    kind: action === 'charge' ? 'charge' : 'llm',
    worker: 'mocks',
    data: action === 'charge' ? { amountCents: spec.agent!.amountCents } : { costMicroUsd },
  });

/** Agent runs in either style, where some steps die before they call anything and are tried again. */
function correctAgents(seed: number, count: number): Agents {
  const rng = new Rng(seed, 'synthetic-agents');
  const out: Agents = { history: [], effects: [], specs: new Map(), crashes: 0, rng };
  for (let i = 0; i < count; i++) {
    const id = `agent-${i}`;
    const style = rng.pick(['naive', 'recommended'] as const);
    const agent = { style, order: `order-${i}`, amountCents: rng.int(500, 9000) };
    const spec = { id, steps: style === 'naive' ? 1 : 4, stepDurationMs: 0, startTwice: false, agent };
    out.specs.set(id, spec);
    let now = i * 50 * ms;
    out.history.push(event('start_workflow', 'invoke', id, now, { spec }));
    out.history.push(event('start_workflow', 'ok', id, now + ms));
    for (let step = 1; step <= spec.steps; step++) {
      let attempt = 1;
      const worker = `worker-${rng.int(1, 3)}`;
      if (rng.chance(0.3)) {
        out.effects.push(stepEffect(`${id}/${step}`, attempt++, now, null, { worker, outcome: null }));
        const fault = { type: 'kill', targets: [worker], action: 'apply' };
        out.history.push(event('fault', 'ok', `fault-${out.crashes++}`, now + ms, fault));
        now += 10 * ms;
      }
      const began = now;
      for (const action of style === 'naive' ? agentActions : [agentActions[step - 1]!]) {
        out.effects.push(apiCall(spec, action, 1, now + ms));
        now += 10 * ms;
      }
      out.effects.push(stepEffect(`${id}/${step}`, attempt, began, now, { worker }));
      now += ms;
    }
    out.history.push(event('final', 'ok', id, now, { state: 'completed' }));
  }
  return out;
}

const anyAgents = fc
  .record({ seed: fc.nat(), count: fc.integer({ min: 1, max: 8 }) })
  .map(({ seed, count }) => correctAgents(seed, count));
const runs = { numRuns: 10_000 };
const checkOne = (property: 'llm_calls_once' | 'charged_once', a: Agents) =>
  checkers[property](indexRun(a.history, a.effects), defaultParams);

describe('agent runs', () => {
  test('correct runs raise no alarm', async () => {
    await fc.assert(
      fc.property(anyAgents, (a) => {
        for (const property of ['llm_calls_once', 'charged_once'] as const) {
          const result = checkOne(property, a);
          expect(result.anomalies).toEqual([]);
          expect(result.stats.crashes).toBe(a.crashes);
        }
      }),
      runs,
    );
  });

  test('planted repeated calls are found, counted and priced, and nothing else is', async () => {
    await fc.assert(
      fc.property(anyAgents, (a) => {
        const llm = new Set<string>();
        const charged = new Set<string>();
        let [calls, charges, cents] = [0, 0, 0];
        for (const spec of a.rng.shuffle([...a.specs.values()]).slice(0, 3)) {
          const action = a.rng.pick(agentActions);
          for (let n = 0; n < a.rng.int(1, 2); n++) {
            a.effects.push(apiCall(spec, action, n + 2, 1e9 + n * ms));
            if (action === 'charge') {
              charged.add(spec.id);
              charges++;
              cents += spec.agent!.amountCents;
            } else {
              llm.add(`${spec.id}/${action}`);
              calls++;
            }
          }
        }
        const paid = checkOne('llm_calls_once', a);
        expect(new Set(paid.anomalies.flatMap((x) => x.ids))).toEqual(llm);
        expect(paid.stats).toMatchObject({ repeatedCalls: calls, wastedMicroUsd: calls * costMicroUsd });
        const money = checkOne('charged_once', a);
        expect(new Set(money.anomalies.flatMap((x) => x.ids))).toEqual(charged);
        expect(money.stats).toMatchObject({ extraCharges: charges, extraCents: cents });
      }),
      runs,
    );
  });

  test('a double charge is a measurement, explained by what the documentation says about steps', () => {
    const a = correctAgents(1, 1);
    const [spec] = a.specs.values();
    a.effects.push(apiCall(spec!, 'charge', 2, 1e9));
    const source = { quote: 'Steps run at least once.', url: 'https://example.com', retrieved: '2026-01-01' };
    const report = check(
      a.history,
      a.effects,
      {
        system: 'x',
        versions: '*',
        claims: [],
        allowances: [{ property: 'activity_runs', ...source }],
        recommendations: [],
        ambiguities: [],
      },
      { system: 'x', version: '1.0.0', workload: 'agents', options: [], faults: [] },
    );
    const finding = report.findings.find((f) => f.property === 'charged_once');
    expect(finding).toMatchObject({ kind: 'measurement', category: 'charged-again', count: 1 });
    expect(finding!.because).toContain('Steps run at least once.');
  });
});
