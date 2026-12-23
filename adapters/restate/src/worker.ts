import { guardWorker, runStep } from '@faultline/adapter-kit';
import type { WorkflowSpec } from '@faultline/protocol';
import { serve, workflow, type WorkflowContext } from '@restatedev/restate-sdk';

guardWorker();

const steps = workflow({
  name: 'steps',
  handlers: {
    run: async (ctx: WorkflowContext, spec: WorkflowSpec) => {
      const { id } = ctx.request();
      const results: string[] = [];
      for (let i = 1; i <= spec.steps; i++) {
        results.push(await ctx.run(`step-${i}`, () => runStep(spec, i, 1, id, results)));
      }
    },
  },
});

await serve({ services: [steps], port: 9080 });
