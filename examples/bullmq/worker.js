import { Worker } from 'bullmq';

/** In production EMAIL_URL is the email service. In a Faultline run it is the recorder. */
async function sendWelcomeEmail(id) {
  const response = await fetch(`${process.env.EMAIL_URL}/${id}`, {
    method: 'POST',
    // A job can run more than once, for example after its worker was killed. The email
    // service ignores a second request with the same key.
    headers: { 'idempotency-key': `welcome-${id}` },
    body: JSON.stringify({ template: 'welcome' }),
  });
  if (!response.ok) throw new Error(`the email service answered ${response.status}`);
}

const worker = new Worker('signups', (job) => sendWelcomeEmail(job.id), {
  connection: { host: process.env.REDIS_HOST, maxRetriesPerRequest: null },
  concurrency: 5,
  // Notice a dead worker after 10 seconds and not after 30.
  lockDuration: 10_000,
  stalledInterval: 10_000,
  // By default, a job whose worker dies twice is given up.
  maxStalledCount: 10,
});
worker.on('error', (error) => console.error(error.message));
process.on('SIGTERM', () => worker.close());
