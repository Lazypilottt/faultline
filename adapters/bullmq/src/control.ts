import { installedVersion, serveControl } from '@faultline/adapter-kit';
import type { FinalState, JobSpec } from '@faultline/protocol';
import { Queue } from 'bullmq';
import { config, connection, queueName } from './config.ts';

// Producers should fail quickly while Redis is down, and workers should wait.
// See https://docs.bullmq.io/patterns/failing-fast-when-redis-is-down
const queue = new Queue<JobSpec>(queueName, { connection: { ...connection, enableOfflineQueue: false } });
queue.on('error', (error) => console.error('queue:', error.message));

/** For a deduplicated job, the ID of the job that BullMQ kept instead. */
const keptAs = new Map<string, string>();

function toFinal(state: string): FinalState {
  switch (state) {
    case 'completed':
    case 'failed':
      return state;
    case 'unknown':
      return 'missing';
    default:
      return 'pending';
  }
}

serveControl({
  describe: () => ({
    system: 'bullmq',
    version: installedVersion('bullmq'),
    workloads: ['jobs'],
    options: ['delay', 'priority', 'retries', 'dedup', 'concurrencyLimit'],
    config: { ...config, redis: { appendonly: 'yes', maxmemoryPolicy: 'noeviction' } },
  }),
  async setup(workload) {
    await queue.waitUntilReady();
    if (workload.kind === 'jobs' && workload.concurrencyLimit) {
      await queue.setGlobalConcurrency(workload.concurrencyLimit);
    }
  },
  async enqueue(job) {
    const added = await queue.add('job', job, {
      jobId: job.id,
      attempts: job.maxAttempts,
      backoff: config.backoff,
      ...(job.delayMs && { delay: job.delayMs }),
      ...(job.priority && { priority: job.priority }),
      ...(job.dedupKey && { deduplication: { id: job.dedupKey } }),
    });
    const deduplicated = added.id !== job.id;
    if (deduplicated) keptAs.set(job.id, added.id!);
    return { deduplicated, systemId: added.id! };
  },
  async finalStates(items) {
    const states = await Promise.all(items.map((i) => queue.getJobState(keptAs.get(i.id) ?? i.id)));
    return new Map(items.map((item, i) => [item.id, toFinal(states[i]!)]));
  },
  teardown: () => queue.close(),
});
