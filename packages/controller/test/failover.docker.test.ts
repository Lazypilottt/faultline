import { expect, test } from 'vitest';
import { apply, undo } from '../src/nemesis/actions.ts';
import { clusterWith, fault } from './live-cluster.ts';

const c = clusterWith('failover', 'failover');

test('the standby takes over with all committed rows, twice, and clients follow', async () => {
  const isStandby = async (node: string) => (await c.sql(node, 'select pg_is_in_recovery()')).output.trim();
  expect([await isStandby('db'), await isStandby('db-2')]).toEqual(['f', 't']);
  await c.query('worker-1', 'create table kept (x int)');
  const event = fault('failover', ['db', 'db-2']);
  for (const [round, primary, standby] of [
    [1, 'db-2', 'db'],
    [2, 'db', 'db-2'],
  ] as const) {
    await c.query('control', `insert into kept values (${round})`);
    await apply(c.cluster, event);
    expect((await c.query('worker-1', 'select count(*) from kept')).value).toBe(String(round));
    expect((await c.query('control', 'insert into kept values (0) returning x')).value).toBe(0);
    await c.query('control', 'delete from kept where x = 0');
    // The old primary is still down.
    expect((await c.sql(standby, 'select 1')).code).not.toBe(0);
    await undo(c.cluster, event);
    expect([await isStandby(primary), await isStandby(standby)]).toEqual(['f', 't']);
  }
});
