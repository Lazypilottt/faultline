import { DBOS } from '@dbos-inc/dbos-sdk';
import { errorText, guardWorker, node, runStep, sleep } from '@faultline/adapter-kit';
import type { WorkflowSpec } from '@faultline/protocol';
import { config, queueName, systemDatabaseUrl, workflowName } from './config.ts';

guardWorker();

DBOS.registerWorkflow(
  async (workflow: WorkflowSpec) => {
    // Recorded like a step, so it stays the same when the workflow is recovered.
    const execution = await DBOS.randomUUID();
    const results: string[] = [];
    for (let i = 1; i <= workflow.steps; i++) {
      const step = () => runStep(workflow, i, DBOS.stepStatus?.currentAttempt ?? 1, execution, results);
      results.push(await DBOS.runStep(step, { name: `step-${i}`, ...config.stepRetries }));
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
