import { agentActions, type AgentAction, type AgentSpec } from '@faultline/protocol';

/** The mock APIs stand for the outside world, so like the witness they are on a network without faults. */
const base = () => process.env.FAULTLINE_APIS_URL ?? 'http://mocks:8090';
const timeoutMs = 8000;

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(`${base()}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`${response.status} from ${path}: ${await response.text()}`);
  return response;
}

interface Delta {
  choices: {
    delta: { content?: string; tool_calls?: { function: { name: string; arguments: string } }[] };
  }[];
}

/** One streamed call to an OpenAI-compatible API. Returns the text, or the arguments of a tool call. */
async function complete(requestId: string, prompt: string, tool?: string): Promise<string> {
  const response = await call('/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client-request-id': requestId },
    body: JSON.stringify({
      model: 'mock-1',
      stream: true,
      messages: [
        { role: 'system', content: 'You are the ordering agent of a small shop.' },
        { role: 'user', content: prompt },
      ],
      ...(tool && { tools: [{ type: 'function', function: { name: tool } }] }),
    }),
  });
  let answer = '';
  for (const line of (await response.text()).split('\n')) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
    const { delta } = (JSON.parse(line.slice(6)) as Delta).choices[0]!;
    answer += delta.content ?? delta.tool_calls?.[0]?.function.arguments ?? '';
  }
  return answer;
}

interface Turn {
  id: string;
  agent: AgentSpec;
  /** What the actions before this one returned. */
  earlier: readonly string[];
  idempotencyKey: string | undefined;
}

const actions: Record<AgentAction, (turn: Turn) => Promise<string>> = {
  plan: ({ id, agent }) => complete(`${id}/plan`, `A customer wants to pay for ${agent.order}. Make a plan.`),
  async lookup({ id, agent, earlier }) {
    const prompt = `Plan: ${earlier.at(-1)}\nLook up ${agent.order}.`;
    const { order } = JSON.parse(await complete(`${id}/lookup`, prompt, 'get_order')) as { order: string };
    return (await call(`/v1/orders/${order}`)).text();
  },
  async charge({ id, agent, idempotencyKey }) {
    const response = await call('/v1/charges', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(idempotencyKey && { 'idempotency-key': idempotencyKey }),
      },
      body: JSON.stringify({ amount: agent.amountCents, currency: 'usd', metadata: { run: id } }),
    });
    return ((await response.json()) as { id: string }).id;
  },
  confirm: ({ id, earlier }) =>
    complete(`${id}/confirm`, `The payment ${earlier.at(-1)} went through. Write to the customer.`),
};

/**
 * One step of an agent run. In the naive style this is the whole agent.
 *
 * In the recommended style, the key is made from the engine's ID for this
 * execution and the action, so every retry of the charge carries the same one.
 */
export async function agentStep(
  id: string,
  agent: AgentSpec,
  step: number,
  execution: string,
  earlier: readonly string[],
): Promise<string> {
  if (agent.style === 'recommended') {
    const action = agentActions[step - 1]!;
    return actions[action]({ id, agent, earlier, idempotencyKey: `${execution}/${action}` });
  }
  const results: string[] = [];
  for (const action of agentActions) {
    results.push(await actions[action]({ id, agent, earlier: results, idempotencyKey: undefined }));
  }
  return results.at(-1)!;
}
