import { NativeConnection, Worker } from '@temporalio/worker';

/** In production these are the payment provider and the warehouse. In a Faultline run they are the recorder. */
async function call(url, id, headers = {}) {
  const response = await fetch(`${url}/${id}`, { method: 'POST', headers });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
}

// An activity can run more than once: Temporal cannot know how far a dead worker got.
// With an idempotency key, the second request has no effect. Without one, it charges again.
const key = (name, id) =>
  process.env.IDEMPOTENCY_KEYS === 'no' ? {} : { 'idempotency-key': `${name}-${id}` };

const activities = {
  charge: (id) => call(process.env.PAYMENTS_URL, id, key('charge', id)),
  ship: (id) => call(process.env.WAREHOUSE_URL, id, key('ship', id)),
};

const worker = await Worker.create({
  connection: await NativeConnection.connect({ address: process.env.TEMPORAL_ADDRESS }),
  taskQueue: 'orders',
  workflowBundle: { codePath: '/app/workflow-bundle.js' },
  activities,
});
await worker.run();
