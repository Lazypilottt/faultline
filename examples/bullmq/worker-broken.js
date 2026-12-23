import { Worker } from 'bullmq';

/**
 * Broken on purpose: sends its emails in batches. A job counts as done as soon as its
 * email is in the batch, so a worker that is killed takes the whole batch with it.
 */
const batch = [];
setInterval(async () => {
  const ids = batch.splice(0);
  await Promise.all(ids.map((id) => fetch(`${process.env.EMAIL_URL}/${id}`, { method: 'POST' })));
}, 2000);

const worker = new Worker('signups', async (job) => batch.push(job.id), {
  connection: { host: process.env.REDIS_HOST, maxRetriesPerRequest: null },
  concurrency: 5,
  lockDuration: 10_000,
  stalledInterval: 10_000,
  maxStalledCount: 10,
});
worker.on('error', (error) => console.error(error.message));
process.on('SIGTERM', () => worker.close());
