import { proxyActivities } from '@temporalio/workflow';

const { charge, ship } = proxyActivities({
  startToCloseTimeout: '10 seconds',
  retry: { initialInterval: '200 milliseconds' },
});

export async function order(id) {
  await charge(id);
  await ship(id);
}
