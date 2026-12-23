import type { AddressInfo } from 'node:net';
import type { WorkflowSpec } from '@faultline/protocol';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { agentStep } from '../src/agent.ts';
import { createMocks, type Usage } from '../src/mocks.ts';
import type { EffectInput } from '../src/witness.ts';

const effects: EffectInput[] = [];
const observations: string[] = [];
let server: ReturnType<typeof createMocks>;
let url: string;

beforeEach(async () => {
  effects.length = 0;
  observations.length = 0;
  server = createMocks(
    {
      effect: (input, body) => {
        effects.push(input);
        return body();
      },
      observe: (kind) => {
        observations.push(kind);
        return Promise.resolve();
      },
    },
    { llmLatencyMs: [20, 40], chargeLatencyMs: [20, 40], price: { input: 3, output: 15 } },
  );
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv('FAULTLINE_APIS_URL', url);
});
afterEach(() => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  server.close();
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) =>
  fetch(`${url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    ...(signal && { signal }),
  });
const chat = { model: 'mock-1', messages: [{ role: 'user', content: 'Where is order-7?' }] };
const payment = { amount: 1250, currency: 'usd', metadata: { run: 'agent-1' } };
const callsOf = (kind: string) => effects.filter((e) => e.kind === kind);

describe('the mock LLM', () => {
  test('answers like the chat completions API, and the same way every time', async () => {
    const ask = async () =>
      (await post('/v1/chat/completions', chat, { 'x-client-request-id': 'r1' })).json();
    const [first, second] = [await ask(), await ask()] as { choices: unknown[]; usage: object }[];
    expect(first!.choices).toEqual(second!.choices);
    expect(first).toMatchObject({
      object: 'chat.completion',
      choices: [{ message: { role: 'assistant' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5 },
    });
  });

  test('streams chunks that end with the token usage', async () => {
    const text = await (await post('/v1/chat/completions', { ...chat, stream: true })).text();
    const lines = text.split('\n').filter((l) => l.startsWith('data: '));
    expect(lines.at(-1)).toBe('data: [DONE]');
    expect(JSON.parse(lines.at(-2)!.slice(6))).toMatchObject({ usage: { prompt_tokens: 5 } });
    expect(lines.length).toBeGreaterThan(4);
  });

  test('calls a tool if it is given one', async () => {
    const tools = [{ type: 'function', function: { name: 'get_order' } }];
    const answer = await (await post('/v1/chat/completions', { ...chat, tools })).json();
    expect(answer).toMatchObject({
      choices: [
        {
          message: { tool_calls: [{ function: { name: 'get_order', arguments: '{"order":"order-7"}' } }] },
          finish_reason: 'tool_calls',
        },
      ],
    });
  });

  test('counts tokens and cost for each request ID, also for a caller that has gone', async () => {
    const headers = { 'x-client-request-id': 'r1' };
    await (await post('/v1/chat/completions', chat, headers)).json();
    await expect(post('/v1/chat/completions', chat, headers, AbortSignal.timeout(10))).rejects.toThrow();
    await vi.waitFor(async () => {
      const { r1 } = (await (await fetch(`${url}/v1/usage`)).json()) as { r1: Usage };
      expect(r1).toMatchObject({ calls: 2, promptTokens: 10 });
      expect(r1.costMicroUsd).toBe(10 * 3 + r1.completionTokens * 15);
    });
    expect(callsOf('llm').map((e) => e.attempt)).toEqual([1, 2]);
  });

  test('refuses nonsense', async () => {
    expect((await post('/v1/chat/completions', { model: 'mock-1' })).status).toBe(400);
    expect((await post('/v1/nothing', {})).status).toBe(404);
  });
});

describe('the mock payments API', () => {
  test('charges again for every request without a key', async () => {
    await post('/v1/charges', payment);
    await post('/v1/charges', payment);
    expect(callsOf('charge').map((e) => e.data?.amountCents)).toEqual([1250, 1250]);
  });

  test('charges once per idempotency key, also when requests overlap', async () => {
    const send = async () => {
      const response = await post('/v1/charges', payment, { 'idempotency-key': 'k1' });
      return { replayed: response.headers.get('idempotent-replayed'), charge: await response.json() };
    };
    const [a, b] = await Promise.all([send(), send()]);
    const c = await send();
    expect(a.charge).toEqual(b.charge);
    expect(a.charge).toEqual(c.charge);
    expect([a.replayed, b.replayed, c.replayed].filter(Boolean)).toHaveLength(2);
    expect(callsOf('charge')).toHaveLength(1);
    expect(observations).toEqual(['charge-replayed', 'charge-replayed']);
  });

  test('refuses a key that was used for another charge', async () => {
    await post('/v1/charges', payment, { 'idempotency-key': 'k1' });
    const other = await post('/v1/charges', { ...payment, amount: 1 }, { 'idempotency-key': 'k1' });
    expect(other.status).toBe(400);
  });
});

describe('the agent', () => {
  const spec = (style: 'naive' | 'recommended'): WorkflowSpec & { agent: object } => ({
    id: 'agent-1',
    steps: style === 'naive' ? 1 : 4,
    stepDurationMs: 0,
    startTwice: false,
    agent: { style, order: 'order-1', amountCents: 1250 },
  });
  const ids = () => effects.map((e) => e.id);

  test('naive: one step does everything, and charges again if it is repeated', async () => {
    const { id, agent } = spec('naive');
    await agentStep(id, agent, 1, 'run-1', []);
    expect(ids()).toEqual(['agent-1/plan', 'agent-1/lookup', 'agent-1/charge', 'agent-1/confirm']);
    await agentStep(id, agent, 1, 'run-1', []);
    expect(callsOf('charge')).toHaveLength(2);
  });

  test('recommended: one action per step, and a repeated charge is not made twice', async () => {
    const { id, agent } = spec('recommended');
    const results: string[] = [];
    for (const step of [1, 2, 3, 3, 4]) {
      results[step - 1] = await agentStep(id, agent, step, 'run-1', results.slice(0, step - 1));
    }
    expect(ids()).toEqual(['agent-1/plan', 'agent-1/lookup', 'agent-1/charge', 'agent-1/confirm']);
    expect(results[1]).toContain('"order":"order-1"');
    expect(results[2]).toMatch(/^ch_/);
  });
});
