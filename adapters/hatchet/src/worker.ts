import { errorText, guardWorker, node, sleep } from '@faultline/adapter-kit';
import { config, hatchet, step, steps } from './workflows.ts';

guardWorker();

for (;;) {
  try {
    const worker = await hatchet.worker(node(), {
      workflows: [steps, step],
      slots: config.slots,
      durableSlots: config.durableSlots,
    });
    await worker.start();
  } catch (error) {
    console.error('the worker stopped, starting it again:', errorText(error));
  }
  await sleep(1000);
}
