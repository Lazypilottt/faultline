import { errorText, guardWorker, node, runStep, sleep } from '@faultline/adapter-kit';
import type { WorkflowSpec } from '@faultline/protocol';
import { connect } from 'inngest/connect';
import { config, eventName, inngest, probeName } from './config.ts';

guardWorker();

const steps = inngest.createFunction(
  { id: 'steps', triggers: [{ event: eventName }], retries: config.retries },
  async ({ event, step, runId, attempt }) => {
    const workflow = event.data as WorkflowSpec;
    const results: string[] = [];
    for (let i = 1; i <= workflow.steps; i++) {
      results.push(await step.run(`step-${i}`, () => runStep(workflow, i, attempt + 1, runId, results)));
    }
  },
);

const probe = inngest.createFunction({ id: 'probe', triggers: [{ event: probeName }] }, () => 'ready');

for (;;) {
  try {
    const connection = await connect({
      apps: [{ client: inngest, functions: [steps, probe] }],
      instanceId: node(),
      maxWorkerConcurrency: config.maxWorkerConcurrency,
    });
    await connection.closed;
  } catch (error) {
    console.error('the connection ended, starting again:', errorText(error));
  }
  await sleep(1000);
}
