import { DBOSClient } from '@dbos-inc/dbos-sdk';
import { installedVersion, serveControl, sleep } from '@faultline/adapter-kit';
import type { FinalState } from '@faultline/protocol';
import { config, queueName, systemDatabaseUrl, workflowName } from './config.ts';

let client: DBOSClient;

function toFinal(status: string): FinalState {
  switch (status) {
    case 'SUCCESS':
      return 'completed';
    case 'ERROR':
    case 'CANCELLED':
    case 'MAX_RECOVERY_ATTEMPTS_EXCEEDED':
      return 'failed';
    default:
      return 'pending';
  }
}

serveControl({
  describe: () => ({
    system: 'dbos',
    version: installedVersion('@dbos-inc/dbos-sdk'),
    workloads: ['workflows', 'agents'],
    options: [],
    config: { ...config },
  }),
  async setup() {
    client = await DBOSClient.create({ systemDatabaseUrl, applicationName: 'faultline' });
    // The workers create the schema and the queue. Enqueueing works once both exist.
    for (let i = 0; ; i++) {
      try {
        await client.checkConnection();
        await client.listWorkflows({ limit: 1 });
        break;
      } catch (error) {
        if (i === 40) throw error;
        await sleep(500);
      }
    }
  },
  async startWorkflow(workflow) {
    const handle = await client.enqueue(
      { workflowName, queueName, workflowID: workflow.id, appVersion: config.applicationVersion },
      workflow,
    );
    return { systemId: handle.workflowID };
  },
  async finalStates(items) {
    const found = await client.listWorkflows({ workflowIDs: items.map((i) => i.id), loadInput: false });
    const states = new Map(found.map((w) => [w.workflowID, toFinal(w.status)]));
    return new Map(items.map((i) => [i.id, states.get(i.id) ?? 'missing']));
  },
  teardown: () => client.destroy(),
});
