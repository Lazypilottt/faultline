import { installedVersion, serveControl, sleep } from '@faultline/adapter-kit';
import type { FinalState } from '@faultline/protocol';
import { IdempotencyCollisionError } from '@hatchet-dev/typescript-sdk/v1';
import { config, hatchet, steps } from './workflows.ts';

const runs = new Map<string, string>();

async function finalState(id: string): Promise<FinalState> {
  const run = runs.get(id);
  if (!run) return 'unknown';
  switch (String(await hatchet.runs.get_status(run))) {
    case 'COMPLETED':
      return 'completed';
    case 'FAILED':
    case 'CANCELLED':
      return 'failed';
    default:
      return 'pending';
  }
}

serveControl({
  describe: () => ({
    system: 'hatchet',
    version: installedVersion('@hatchet-dev/typescript-sdk'),
    workloads: ['workflows', 'agents'],
    options: [],
    config: { ...config, server: 'v0.126.5', store: 'PostgreSQL 16', queue: 'RabbitMQ 3' },
  }),
  async setup() {
    // Workflows can be started once a worker has registered them.
    for (let i = 0; ; i++) {
      try {
        const { rows } = await hatchet.workflows.list({ name: steps.name });
        if (rows?.length) break;
        throw new Error('no worker has registered the workflow yet');
      } catch (error) {
        if (i === 80) throw error;
        await sleep(500);
      }
    }
  },
  async startWorkflow(workflow) {
    try {
      const run = await steps.runNoWait({ ...workflow });
      const systemId = await run.getWorkflowRunId();
      runs.set(workflow.id, systemId);
      return { deduplicated: false, systemId };
    } catch (error) {
      if (!(error instanceof IdempotencyCollisionError)) throw error;
      runs.set(workflow.id, error.existingRunExternalId);
      return { deduplicated: true, systemId: error.existingRunExternalId };
    }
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
