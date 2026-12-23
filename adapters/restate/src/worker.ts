import { guardWorker, runStep } from '@faultline/adapter-kit';
import type { WorkflowSpec } from '@faultline/protocol';
import { serve, workflow, type WorkflowContext } from '@restatedev/restate-sdk';

guardWorker();

const steps = workflow({
  name: 'steps',
  handlers: {
    run: async (ctx: WorkflowContext, spec: WorkflowSpec) => {
      const { id } = ctx.request();
      for (let i = 1; i <= spec.steps; i++) {
        await ctx.run(`step-${i}`, () => runStep(spec, i, 1, id));
      }
    },
  },
});

await serve({ services: [steps], port: 9080 });
