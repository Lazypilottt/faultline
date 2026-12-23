import { DBOS } from '@dbos-inc/dbos-sdk';
import { errorText, guardWorker, node, runStep, sleep } from '@faultline/adapter-kit';
import type { WorkflowSpec } from '@faultline/protocol';
import { config, queueName, systemDatabaseUrl, workflowName } from './config.ts';

guardWorker();

DBOS.registerWorkflow(
  async (workflow: WorkflowSpec) => {
    // Recorded like a step, so it stays the same when the workflow is recovered.
    const execution = await DBOS.randomUUID();
    for (let i = 1; i <= workflow.steps; i++) {
      await DBOS.runStep(() => runStep(workflow, i, 1, execution), { name: `step-${i}` });
    }
  },
  { name: workflowName },
);

DBOS.setConfig({
  name: 'faultline',
  systemDatabaseUrl,
  executorID: node(),
  applicationVersion: config.applicationVersion,
});
for (;;) {
  try {
    await DBOS.launch();
    await DBOS.registerQueue(queueName);
    break;
  } catch (error) {
    console.error('could not launch, trying again:', errorText(error));
    await DBOS.shutdown().catch(() => undefined);
    await sleep(1000);
  }
}
