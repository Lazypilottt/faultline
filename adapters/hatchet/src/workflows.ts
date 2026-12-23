import { readFileSync } from 'node:fs';
import { runStep } from '@faultline/adapter-kit';
import type { WorkflowSpec } from '@faultline/protocol';
import { HatchetClient } from '@hatchet-dev/typescript-sdk/v1';

export const hatchet = HatchetClient.init({ token: readFileSync('/config/token', 'utf8').trim() });

export const config = {
  steps: 'child tasks of a durable task',
  retries: 5,
  executionTimeout: '10s',
  slots: 10,
  durableSlots: 100,
} as const;

type StepInput = { workflow: WorkflowSpec; step: number; execution: string; earlier: string[] };

export const step = hatchet.task({
  name: 'step',
  retries: config.retries,
  executionTimeout: config.executionTimeout,
  scheduleTimeout: '1h',
  fn: async ({ workflow, step, execution, earlier }: StepInput, ctx) => ({
    result: await runStep(workflow, step, ctx.retryCount() + 1, execution, earlier),
  }),
});

// `WorkflowSpec` is an interface, which the SDK's JSON types do not accept as an input.
type StepsInput = Pick<WorkflowSpec, keyof WorkflowSpec>;

export const steps = hatchet.durableTask({
  name: 'steps',
  retries: config.retries,
  executionTimeout: '1h',
  scheduleTimeout: '1h',
  idempotency: { strategy: 'ttl', expression: 'input.id', ttlMs: 24 * 60 * 60 * 1000 },
  fn: async (workflow: StepsInput, ctx) => {
    const execution = ctx.workflowRunId();
    const earlier: string[] = [];
    for (let i = 1; i <= workflow.steps; i++) {
      const { result } = await step.run({ workflow, step: i, execution, earlier });
      earlier.push(result);
    }
    return { steps: workflow.steps };
  },
});
