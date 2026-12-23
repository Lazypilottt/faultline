export const queueName = 'faultline';

export const connection = { host: process.env.REDIS_HOST ?? 'redis', port: 6379 };

/** Everything here follows https://docs.bullmq.io/guide/going-to-production or is a default. */
export const config = {
  concurrency: 4,
  lockDuration: 30_000,
  stalledInterval: 30_000,
  maxStalledCount: 1,
  backoff: { type: 'exponential', delay: 250 },
  // The docs suggest removing old jobs. Faultline keeps them, to read their final states.
  keepJobs: true,
} as const;
