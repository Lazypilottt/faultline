import { errorText, guardWorker, node, runStep, sleep } from '@faultline/adapter-kit';
import type { WorkflowSpec } from '@faultline/protocol';
import { connect } from 'inngest/connect';
import { config, eventName, inngest } from './config.ts';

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

for (;;) {
  try {
    const connection = await connect({
      apps: [{ client: inngest, functions: [steps] }],
      instanceId: node(),
      maxWorkerConcurrency: config.maxWorkerConcurrency,
    });
    await connection.closed;
  } catch (error) {
    console.error('the connection ended, starting again:', errorText(error));
  }
  await sleep(1000);
}
