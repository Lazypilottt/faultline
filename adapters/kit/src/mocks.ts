import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Rng } from '@faultline/protocol';
import { z } from 'zod';
import { errorText, sleep } from './env.ts';
import type { EffectInput } from './witness.ts';

/** Where the mocks write down what they did. In a cluster, that is the witness. */
export interface MockLedger {
  effect<T>(input: EffectInput, body: () => Promise<T>): Promise<T>;
  observe(kind: string, id: string | null, data?: Record<string, unknown>): Promise<void>;
}

export interface MockConfig {
  /** How long an answer from the LLM takes in total, shortest and longest. */
  llmLatencyMs: [number, number];
  /** How long a charge takes. */
  chargeLatencyMs: [number, number];
  /** Price per million tokens, in dollars. */
  price: { input: number; output: number };
}

export const defaultMockConfig: MockConfig = {
  llmLatencyMs: [300, 1200],
  chargeLatencyMs: [100, 400],
  price: { input: 3, output: 15 },
};

const chatRequest = z.object({
  model: z.string(),
  messages: z.array(z.object({ role: z.string(), content: z.string() })).min(1),
  stream: z.boolean().default(false),
  tools: z
    .array(z.object({ type: z.literal('function'), function: z.object({ name: z.string() }) }))
    .optional(),
});

const chargeRequest = z.object({
  amount: z.number().int().positive(),
  currency: z.string(),
  metadata: z.object({ run: z.string() }),
});

export interface Usage {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  /** In millionths of a dollar, which keeps the sums exact. */
  costMicroUsd: number;
}

class BadRequest extends Error {}

const words =
  'the order is ready and we will ship it to you as soon as we can thank you for your patience'.split(' ');
const header = (req: IncomingMessage, name: string) => {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

async function parseBody<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new BadRequest('the body is not valid JSON');
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequest(z.prettifyError(parsed.error));
  return parsed.data;
}

const json = (res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) =>
  void res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value));

/**
 * An OpenAI-compatible chat API and a payments API, with no model and no bank
 * behind them. Neither cares whether the caller is still there: a request that
 * was received is worked on, billed and recorded, as in the real world.
 */
export function createMocks(ledger: MockLedger, config: MockConfig = defaultMockConfig): Server {
  const usage = new Map<string, Usage>();
  const charged = new Map<string, number>();
  const byKey = new Map<string, { payload: string; charge: Promise<object> }>();

  async function chat(req: IncomingMessage, res: ServerResponse) {
    const request = await parseBody(req, chatRequest);
    const id = header(req, 'x-client-request-id') ?? randomUUID();
    const total = usage.get(id) ?? { calls: 0, promptTokens: 0, completionTokens: 0, costMicroUsd: 0 };
    usage.set(id, total);
    total.calls++;

    // The answer to a request depends on its ID alone, so equal seeds see equal answers and latencies.
    const rng = new Rng(0, id);
    const promptTokens = Math.ceil(request.messages.reduce((n, m) => n + m.content.length, 0) / 4);
    const completionTokens = rng.int(20, 80);
    const latency = rng.int(...config.llmLatencyMs);
    const costMicroUsd = promptTokens * config.price.input + completionTokens * config.price.output;

    const tool = request.tools?.[0]?.function.name;
    const order = /order-\d+/.exec(request.messages.at(-1)!.content)?.[0] ?? 'order-0';
    const text = Array.from({ length: completionTokens }, () => rng.pick(words));
    const pieces = tool
      ? [
          {
            tool_calls: [
              {
                index: 0,
                id: `call_${id}`,
                type: 'function',
                function: { name: tool, arguments: JSON.stringify({ order }) },
              },
            ],
          },
        ]
      : Array.from({ length: Math.ceil(text.length / 10) }, (_, i) => ({
          content: `${text.slice(i * 10, i * 10 + 10).join(' ')} `,
        }));
    const finish = tool ? 'tool_calls' : 'stop';
    const envelope = { id: `chatcmpl-${id}`, created: Math.floor(Date.now() / 1000), model: request.model };
    const tokens = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    };

    const data = { model: request.model, promptTokens, completionTokens, costMicroUsd };
    await ledger.effect(
      { id, kind: 'llm', attempt: total.calls, payload: request.messages, data },
      async () => {
        if (!request.stream) return sleep(latency);
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        const chunk = (delta: object, finish_reason: string | null) =>
          res.write(
            `data: ${JSON.stringify({ ...envelope, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
          );
        for (const piece of pieces) {
          await sleep(latency / pieces.length);
          chunk(piece, null);
        }
        chunk({}, finish);
        return undefined;
      },
    );
    total.promptTokens += promptTokens;
    total.completionTokens += completionTokens;
    total.costMicroUsd += costMicroUsd;
    if (request.stream) {
      res.end(
        `data: ${JSON.stringify({ ...envelope, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: null }], usage: tokens })}\n\ndata: [DONE]\n\n`,
      );
      return;
    }
    const message = {
      role: 'assistant',
      content: tool ? null : text.join(' '),
      ...(tool && 'tool_calls' in pieces[0]! && { tool_calls: pieces[0].tool_calls }),
    };
    json(res, 200, {
      ...envelope,
      object: 'chat.completion',
      choices: [{ index: 0, message, finish_reason: finish }],
      usage: tokens,
    });
  }

  async function charge(req: IncomingMessage, res: ServerResponse) {
    const request = await parseBody(req, chargeRequest);
    const { amount, metadata } = request;
    const id = `${metadata.run}/charge`;
    const key = header(req, 'idempotency-key');
    const payload = JSON.stringify(request);
    const latency = new Rng(0, id).int(...config.chargeLatencyMs);

    const make = async () => {
      const attempt = (charged.get(id) ?? 0) + 1;
      charged.set(id, attempt);
      const chargeId = `ch_${randomUUID().slice(0, 8)}`;
      const data = { amountCents: amount, chargeId, ...(key && { idempotencyKey: key }) };
      await ledger.effect({ id, kind: 'charge', attempt, payload: request, data }, () => sleep(latency / 2));
      return { id: chargeId, object: 'charge', amount, currency: request.currency, status: 'succeeded' };
    };

    const known = key === undefined ? undefined : byKey.get(key);
    if (known && known.payload !== payload)
      throw new BadRequest('this idempotency key was used for another charge');
    const made = known?.charge ?? make();
    if (key !== undefined && !known) {
      byKey.set(key, { payload, charge: made });
      // A charge that failed did not happen, so its key can be used again.
      made.catch(() => byKey.delete(key));
    }
    const result = await made;
    if (known) await ledger.observe('charge-replayed', id, { idempotencyKey: key });
    // The money has moved, but the caller does not know it yet.
    await sleep(latency / 2);
    json(res, 200, result, known ? { 'idempotent-replayed': 'true' } : {});
  }

  return createServer((req, res) => {
    const path = req.url ?? '';
    const handle = async () => {
      if (req.method === 'GET' && path === '/health') return json(res, 200, { ok: true });
      if (req.method === 'GET' && path === '/v1/usage') return json(res, 200, Object.fromEntries(usage));
      if (req.method === 'GET' && path.startsWith('/v1/orders/'))
        return json(res, 200, { order: path.slice('/v1/orders/'.length), status: 'open' });
      if (req.method === 'POST' && path === '/v1/chat/completions') return chat(req, res);
      if (req.method === 'POST' && path === '/v1/charges') return charge(req, res);
      return json(res, 404, { error: { message: `there is no ${req.method} ${path}` } });
    };
    handle().catch((error: unknown) => {
      if (!(error instanceof BadRequest)) console.error(`${path} failed:`, error);
      if (res.headersSent) res.destroy();
      else json(res, error instanceof BadRequest ? 400 : 500, { error: { message: errorText(error) } });
    });
  });
}
