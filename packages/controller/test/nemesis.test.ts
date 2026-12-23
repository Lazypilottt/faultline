import type { FaultEvent } from '@faultline/protocol';
import { expect, test } from 'vitest';
import type { Cluster } from '../src/cluster.ts';
import { Nemesis } from '../src/nemesis/index.ts';
import { sleep } from '../src/util.ts';

const cluster = {
  nodes: ['worker-1', 'worker-2', 'db'].map((name) => ({ name, role: name === 'db' ? 'db' : 'worker' })),
} as unknown as Cluster;

const event = (id: string, at: number, targets: string[], type: FaultEvent['type'] = 'kill'): FaultEvent => ({
  ...{ id, type, at, durationMs: 10, targets },
});

/** Run a schedule in which undoing any fault takes 100 ms, and return what happened in which order. */
async function order(schedule: FaultEvent[], failing = ''): Promise<string[]> {
  const nemesis = new Nemesis(cluster, {
    apply: (_, e) => (e.id === failing ? Promise.reject(new Error('no')) : Promise.resolve()),
    undo: () => sleep(100),
  });
  await nemesis.run(schedule);
  return nemesis.log.map((e) => `${(e.data as { action: string }).action} ${e.id} ${e.phase}`);
}

test('a fault waits until the one before it on the same node is undone', async () => {
  const log = await order([event('a', 0, ['worker-1']), event('b', 30, ['worker-1'])]);
  expect(log.indexOf('apply b invoke')).toBeGreaterThan(log.indexOf('undo a ok'));
});

test('faults on other nodes do not wait', async () => {
  const log = await order([event('a', 0, ['worker-1']), event('b', 30, ['worker-2'])]);
  expect(log.indexOf('apply b invoke')).toBeLessThan(log.indexOf('undo a ok'));
});

test('a partition waits for the database, whose address it needs', async () => {
  const schedule = [event('a', 0, ['db'], 'restart-db'), event('b', 30, ['worker-1'], 'partition')];
  const log = await order(schedule);
  expect(log.indexOf('apply b invoke')).toBeGreaterThan(log.indexOf('undo a ok'));
});

test('a fault that cannot be applied does not hold up the next one', async () => {
  const log = await order([event('a', 0, ['db']), event('b', 30, ['db'])], 'a');
  expect(log).toContain('apply a info');
  expect(log.at(-1)).toBe('undo b ok');
});
