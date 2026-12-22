import { guardWorker, runJob } from '@faultline/adapter-kit';
import type { JobSpec } from '@faultline/protocol';

guardWorker();

/** Pass this to the system's own worker API. Attempts count from 1, and errors must propagate. */
export const handler = (job: JobSpec, attempt: number) => runJob(job, attempt);
