import { guardWorker, record, runJob } from '@faultline/adapter-kit';
import type { JobSpec } from '@faultline/protocol';
import { Worker } from 'bullmq';
import { config, connection, queueName } from './config.ts';

guardWorker();

const worker = new Worker<JobSpec>(queueName, (job) => runJob(job.data, job.attemptsMade + 1), {
  connection: { ...connection, maxRetriesPerRequest: null },
  concurrency: config.concurrency,
  lockDuration: config.lockDuration,
  stalledInterval: config.stalledInterval,
  maxStalledCount: config.maxStalledCount,
});
worker.on('completed', (job) => record({ op: 'ack', phase: 'ok', id: job.data.id }));
worker.on('stalled', (id) => record({ op: 'retry', phase: 'ok', id, data: { reason: 'stalled' } }));
worker.on('error', (error) => console.error('worker:', error.message));
