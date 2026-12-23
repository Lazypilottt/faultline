import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import { Queue } from 'bullmq';

const queue = new Queue('signups', { connection: { host: process.env.REDIS_HOST } });
queue.on('error', (error) => console.error(error.message));

const routes = {
  /** Start one job under the given ID. */
  async '/start'({ id }) {
    await queue.add('welcome', {}, { jobId: id, attempts: 5, backoff: { type: 'exponential', delay: 200 } });
    return {};
  },
  /** Say how each job is doing: completed, failed, pending or missing. */
  async '/status'({ ids }) {
    const names = { completed: 'completed', failed: 'failed', unknown: 'missing' };
    const states = await Promise.all(ids.map((id) => queue.getJobState(id)));
    return Object.fromEntries(ids.map((id, i) => [id, names[states[i]] ?? 'pending']));
  },
};

createServer(async (request, response) => {
  try {
    const answer = await routes[request.url](await json(request));
    response.end(JSON.stringify(answer));
  } catch (error) {
    response.writeHead(500).end(error.message);
  }
}).listen(3000);
