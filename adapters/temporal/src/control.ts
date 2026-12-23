import { installedVersion, serveControl } from '@faultline/adapter-kit';
import type { FinalState } from '@faultline/protocol';
import {
  Client,
  Connection,
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
} from '@temporalio/client';
import { address, taskQueue } from './config.ts';
import type { steps } from './workflows.ts';

const client = new Client({ connection: Connection.lazy({ address }) });

async function finalState(workflowId: string): Promise<FinalState> {
  try {
    const { status } = await client.workflow.getHandle(workflowId).describe();
    if (status.name === 'COMPLETED') return 'completed';
    return status.name === 'RUNNING' ? 'pending' : 'failed';
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return 'missing';
    throw error;
  }
}

serveControl({
  describe: () => ({
    system: 'temporal',
    version: installedVersion('@temporalio/worker'),
    workloads: ['workflows', 'agents'],
    options: [],
    config: {
      serverImage: 'temporalio/auto-setup:1.29',
      persistence: 'PostgreSQL 16',
      startToCloseTimeout: '10s',
      retryPolicy: 'default',
      workflowIdReusePolicy: 'REJECT_DUPLICATE',
    },
  }),
  async setup() {
    await client.connection.ensureConnected();
  },
  async startWorkflow(workflow) {
    try {
      const handle = await client.workflow.start<typeof steps>('steps', {
        workflowId: workflow.id,
        taskQueue,
        args: [workflow],
        // With the default policy, an ID may be used again once its workflow has closed.
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
      });
      return { deduplicated: false, systemId: handle.firstExecutionRunId };
    } catch (error) {
      if (error instanceof WorkflowExecutionAlreadyStartedError) return { deduplicated: true };
      throw error;
    }
  },
  async finalStates(items) {
    const found = new Map<string, FinalState>();
    const queue = [...items];
    const ask = async () => {
      for (let item = queue.pop(); item; item = queue.pop()) found.set(item.id, await finalState(item.id));
    };
    await Promise.all(Array.from({ length: 20 }, ask));
    return found;
  },
  teardown: () => client.connection.close(),
});
