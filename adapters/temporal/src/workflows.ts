import type { WorkflowSpec } from '@faultline/protocol';
import { proxyActivities } from '@temporalio/workflow';
import type * as activities from './activities.ts';

// The docs ask for a Start-To-Close Timeout longer than the activity can take.
// Steps take well under a second, and a whole agent run about three. The retry policy is the default: no limit.
const { step } = proxyActivities<typeof activities>({ startToCloseTimeout: '10s' });

export async function steps(workflow: WorkflowSpec): Promise<string[]> {
  const results: string[] = [];
  for (let i = 1; i <= workflow.steps; i++) results.push(await step(workflow, i, results));
  return results;
}
