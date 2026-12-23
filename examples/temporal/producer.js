import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import { Client, Connection, WorkflowNotFoundError } from '@temporalio/client';

const client = new Client({
  connection: await Connection.connect({ address: process.env.TEMPORAL_ADDRESS }),
});

async function status(id) {
  try {
    const { status } = await client.workflow.getHandle(id).describe();
    return { COMPLETED: 'completed', RUNNING: 'pending' }[status.name] ?? 'failed';
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return 'missing';
    throw error;
  }
}

const routes = {
  /** Start one workflow under the given ID. */
  async '/start'({ id }) {
    await client.workflow.start('order', { workflowId: id, taskQueue: 'orders', args: [id] });
    return {};
  },
  /** Say how each workflow is doing: completed, failed, pending or missing. */
  async '/status'({ ids }) {
    return Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await status(id)])));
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
