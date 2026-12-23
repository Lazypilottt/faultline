import { installedVersion, serveControl, sleep } from '@faultline/adapter-kit';
import type { FinalState, WorkflowSpec } from '@faultline/protocol';
import { config, eventName, inngest, probeName } from './config.ts';

const base = process.env.INNGEST_BASE_URL!;
const headers = { authorization: `Bearer ${process.env.INNGEST_SIGNING_KEY!}` };

/** The IDs that the server gave to each workflow's events. A repeated request gets an ID of its own. */
const events = new Map<string, string[]>();

/** The status of the run that an event started, if it started one. */
async function runStatus(event: string): Promise<string | undefined> {
  const response = await fetch(`${base}/v1/events/${event}/runs`, { headers });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`${response.status} from the runs API: ${await response.text()}`);
  const { data } = (await response.json()) as { data: { status: string }[] | null };
  return data?.[0]?.status;
}

async function finalState(id: string): Promise<FinalState> {
  let found: string | undefined;
  for (const event of events.get(id) ?? []) found ??= await runStatus(event);
  if (!events.has(id)) return 'unknown';
  if (!found) return 'missing';
  if (found === 'Completed') return 'completed';
  return found === 'Failed' || found === 'Cancelled' ? 'failed' : 'pending';
}

serveControl({
  describe: () => ({
    system: 'inngest',
    version: installedVersion('inngest'),
    workloads: ['workflows', 'agents'],
    options: [],
    config: {
      ...config,
      connection: 'connect',
      checkpointing: 'default',
      store: 'PostgreSQL 16 and Redis 7',
    },
  }),
  async setup() {
    // An event that arrives before the workers have registered their functions starts nothing.
    for (let i = 0; ; i++) {
      const { ids } = await inngest.send({ name: probeName, data: {} });
      // Asked only once per event, because the server caches the answer for a while.
      await sleep(1500);
      if (await runStatus(ids[0]!)) return;
      if (i === 20) throw new Error('no worker has registered its functions');
    }
  },
  async startWorkflow(workflow: WorkflowSpec) {
    const { ids } = await inngest.send({ id: workflow.id, name: eventName, data: { ...workflow } });
    events.set(workflow.id, [...(events.get(workflow.id) ?? []), ...ids]);
    return { systemId: ids[0]! };
  },
  async finalStates(items) {
    const found = new Map<string, FinalState>();
    const queue = [...items];
    const ask = async () => {
      for (let item = queue.pop(); item; item = queue.pop()) found.set(item.id, await finalState(item.id));
    };
    await Promise.all(Array.from({ length: 10 }, ask));
    return found;
  },
  teardown: () => Promise.resolve(),
});
