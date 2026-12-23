import { guardWorker, sleep } from '@faultline/adapter-kit';
import { NativeConnection, Worker } from '@temporalio/worker';
import * as activities from './activities.ts';
import { address, taskQueue, workflowBundlePath } from './config.ts';

guardWorker();

async function connect(): Promise<NativeConnection> {
  for (;;) {
    try {
      return await NativeConnection.connect({ address });
    } catch (error) {
      console.error('could not connect, trying again:', error);
      await sleep(1000);
    }
  }
}

const worker = await Worker.create({
  connection: await connect(),
  taskQueue,
  workflowBundle: { codePath: workflowBundlePath },
  activities,
});
await worker.run();
