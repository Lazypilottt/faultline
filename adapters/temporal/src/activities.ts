import { runStep } from '@faultline/adapter-kit';
import type { WorkflowSpec } from '@faultline/protocol';
import { Context } from '@temporalio/activity';

export function step(workflow: WorkflowSpec, number: number, earlier: string[]): Promise<string> {
  const { attempt, workflowExecution } = Context.current().info;
  return runStep(workflow, number, attempt, workflowExecution!.runId, earlier);
}
