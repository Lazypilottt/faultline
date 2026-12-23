import { createServer, type IncomingMessage } from 'node:http';
import {
  operations,
  protocolVersion,
  setupRequest,
  stopRequest,
  type Capabilities,
  type ControlOperation,
  type FinalState,
  type JobSpec,
  type JobsWorkload,
  type WorkflowSpec,
  type WorkflowsWorkload,
  type Workload,
} from '@faultline/protocol';
import { errorText, monoUs, record, sleep } from './env.ts';

export interface Accepted {
  /** The system says it collapsed this request into an existing one. */
  deduplicated?: boolean;
  /** The system's own ID for the job or execution. */
  systemId?: string;
}

/** Throw this when a request definitely did not take effect. Any other error means "unknown". */
export class Rejected extends Error {
  override name = 'Rejected';
}

export interface ControlAdapter {
  describe(): Omit<Capabilities, 'protocolVersion' | 'clock'>;
  setup(workload: Workload): Promise<void>;
  enqueue?(job: JobSpec, workload: JobsWorkload): Promise<Accepted>;
  startWorkflow?(workflow: WorkflowSpec, workload: WorkflowsWorkload): Promise<Accepted>;
  /** What the system itself says about each of up to 1,000 items. Omitted items count as unknown. */
  finalStates(items: readonly (JobSpec | WorkflowSpec)[]): Promise<Map<string, FinalState>>;
  teardown(): Promise<void>;
}

const requestTimeoutMs = 15_000;

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${requestTimeoutMs} ms`)), requestTimeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Serve the control protocol. Handles pacing, history and draining for the adapter. */
export function serveControl(adapter: ControlAdapter): void {
  let workload: Workload | undefined;
  let stopping = false;
  let inFlight = 0;
  /** Items the system acknowledged, or might have received. */
  const sent = new Map<string, JobSpec | WorkflowSpec>();

  const request = async (
    op: 'enqueue' | 'start_workflow',
    item: JobSpec | WorkflowSpec,
    send: () => Promise<Accepted>,
  ) => {
    inFlight++;
    record({ op, phase: 'invoke', id: item.id, data: { spec: item } });
    try {
      const accepted = await withTimeout(send());
      sent.set(item.id, item);
      record({ op, phase: 'ok', id: item.id, data: { ...accepted } });
    } catch (error) {
      const phase = error instanceof Rejected ? 'fail' : 'info';
      if (phase === 'info') sent.set(item.id, item);
      record({ op, phase, id: item.id, data: { error: errorText(error) } });
    } finally {
      inFlight--;
    }
  };

  const produce = async (w: Workload) => {
    const began = performance.now();
    const items = w.kind === 'jobs' ? w.jobs : w.workflows;
    for (const [i, item] of items.entries()) {
      const wait = began + (i * 1000) / w.ratePerSec - performance.now();
      if (wait > 0) await sleep(wait);
      if (stopping) return;
      if (w.kind === 'jobs') {
        const job = item as JobSpec;
        void request('enqueue', job, () => adapter.enqueue!(job, w));
      } else {
        const workflow = item as WorkflowSpec;
        const start = () => request('start_workflow', workflow, () => adapter.startWorkflow!(workflow, w));
        void start();
        if (workflow.startTwice) void start();
      }
    }
  };

  /** Completed and failed are final, so each item is asked about only until it gets there. */
  const settled = new Map<string, FinalState>();
  const states = async (batch: number, enough: (found: Map<string, FinalState>) => boolean) => {
    const open = [...sent.values()].filter((item) => !settled.has(item.id));
    const found = new Map<string, FinalState>(settled);
    for (let i = 0; i < open.length && !enough(found); i += batch) {
      for (const [id, state] of await adapter.finalStates(open.slice(i, i + batch))) {
        found.set(id, state);
        if (state === 'completed' || state === 'failed') settled.set(id, state);
      }
    }
    return found;
  };
  const isPending = (state: FinalState) => state === 'pending';

  const handlers: Record<ControlOperation, (body: unknown) => Promise<unknown>> = {
    capabilities: () =>
      Promise.resolve({
        ...adapter.describe(),
        protocolVersion,
        clock: { mono: monoUs(), wall: Date.now() },
      } satisfies Capabilities),
    setup: async (body) => {
      const next = setupRequest.parse(body).workload;
      if (next.kind === 'jobs' ? !adapter.enqueue : !adapter.startWorkflow)
        throw new Error(`this adapter does not run the ${next.kind} workload`);
      await adapter.setup(next);
      workload = next;
      return { ok: true };
    },
    start_workload: () => {
      if (!workload) throw new Error('call setup first');
      const limit = workload.kind === 'jobs' ? workload.concurrencyLimit : undefined;
      record({
        op: 'marker',
        phase: 'ok',
        id: 'workload',
        data: { kind: workload.kind, ...(limit === undefined ? {} : { concurrencyLimit: limit }) },
      });
      void produce(workload);
      return Promise.resolve({ ok: true });
    },
    stop_workload: async (body) => {
      const { final } = stopRequest.parse(body);
      stopping = true;
      // While draining, the first few unfinished items are answer enough. Asking about all
      // of them every second would slow down the very system that is trying to finish.
      const found = final
        ? await states(1000, () => false)
        : await states(50, (some) => [...some.values()].some(isPending));
      let outstanding = inFlight;
      for (const id of sent.keys()) {
        const state = found.get(id) ?? 'unknown';
        if (isPending(state)) outstanding++;
        if (final) record({ op: 'final', phase: 'ok', id, data: { state } });
      }
      return { outstanding };
    },
    teardown: async () => {
      stopping = true;
      await adapter.teardown();
      return { ok: true };
    },
  };

  const server = createServer((req, res) => {
    const reply = (status: number, value: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    const name = req.url?.slice(1) ?? '';
    const operation = operations.find((o) => o === name);
    if (req.method !== 'POST' || !operation) return void reply(404, { error: `unknown operation ${name}` });
    readBody(req)
      .then((body) => handlers[operation](body))
      .then((value) => reply(200, value))
      .catch((error: unknown) => {
        console.error(`${operation} failed:`, error);
        reply(500, { error: errorText(error) });
      });
  });
  server.listen(8080, () => console.log('control endpoint ready'));
  process.on('SIGTERM', () => process.exit(0));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text === '' ? {} : JSON.parse(text);
}

/** Keep a worker alive through broker outages, and log instead of crashing on stray rejections. */
export function guardWorker(): void {
  process.on('unhandledRejection', (error) => console.error('unhandled rejection:', errorText(error)));
  process.on('SIGTERM', () => process.exit(0));
}
