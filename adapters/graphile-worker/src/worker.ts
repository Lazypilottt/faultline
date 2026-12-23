import { errorText, guardWorker, runJob, sleep } from '@faultline/adapter-kit';
import type { JobSpec } from '@faultline/protocol';
import { run } from 'graphile-worker';
import { config, connectionString, task } from './config.ts';

guardWorker();

for (;;) {
  try {
    const runner = await run({
      connectionString,
      concurrency: config.concurrentJobs,
      pollInterval: config.pollInterval,
      noHandleSignals: true,
      taskList: { [task]: (payload, helpers) => runJob(payload as JobSpec, helpers.job.attempts) },
    });
    await runner.promise;
  } catch (error) {
    console.error('the runner stopped, starting it again:', errorText(error));
  }
  await sleep(1000);
}
