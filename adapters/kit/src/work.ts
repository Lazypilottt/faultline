import type { JobSpec, WorkflowSpec } from '@faultline/protocol';
import { agentStep } from './agent.ts';
import { errorText, record, sleep } from './env.ts';
import { effect, PlannedFailure } from './witness.ts';

/** The body of every job in the jobs workload. Call it from the system's own handler. */
export async function runJob(job: JobSpec, attempt: number): Promise<void> {
  record({ op: 'start', phase: 'ok', id: job.id, attempt });
  try {
    await effect({ id: job.id, kind: 'job', attempt, payload: job }, async () => {
      await sleep(job.durationMs);
      if (attempt <= job.failFirst) throw new PlannedFailure(job.id, attempt);
    });
  } catch (error) {
    record({
      op: 'fail',
      phase: 'ok',
      id: job.id,
      attempt,
      data: { planned: error instanceof PlannedFailure, error: errorText(error) },
    });
    throw error;
  }
  record({ op: 'complete', phase: 'ok', id: job.id, attempt });
}

export const stepId = (workflowId: string, step: number) => `${workflowId}/${step}`;

/**
 * The body of every step in the workflows and agents workloads. `execution` is
 * the engine's own ID for this execution, which tells two executions of one
 * workflow ID apart. `earlier` holds the results of the steps before this one.
 */
export async function runStep(
  workflow: WorkflowSpec,
  step: number,
  attempt: number,
  execution: string,
  earlier: readonly string[] = [],
): Promise<string> {
  const id = stepId(workflow.id, step);
  record({ op: 'start', phase: 'ok', id, attempt });
  const result = await effect(
    { id, kind: 'step', attempt, payload: { workflow: workflow.id, step }, data: { execution } },
    async () => {
      if (workflow.agent) return agentStep(workflow.id, workflow.agent, step, execution, earlier);
      await sleep(workflow.stepDurationMs);
      return `${id}:done`;
    },
  );
  record({ op: 'step', phase: 'ok', id, attempt, data: { result } });
  return result;
}
