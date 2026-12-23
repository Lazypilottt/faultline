import { expect, test } from 'vitest';
import { apply, healAll, undo } from '../src/nemesis/actions.ts';
import { clusterWith, fault } from './live-cluster.ts';

const c = clusterWith('faults', 'clock-skew', 'latency', 'drop-connections', 'disk-full');

test('the proxy stands in front of the database for workers only', async () => {
  expect(c.cluster.nodes.filter((n) => n.proxied).map((n) => n.name)).toEqual(['db']);
  const address = async (node: string) => (await c.run(node, 'getent', 'hosts', 'db')).output.split(' ')[0];
  const own = (await c.run('db', 'hostname', '-i')).output.trim();
  expect(await address('control')).toBe(own);
  expect(await address('worker-1')).not.toBe(own);
});

test('clock-skew moves the wall clock of one worker, and nothing else', async () => {
  const clocks = async (node: string) => {
    const script = 'console.log(JSON.stringify([Date.now(), Number(process.hrtime.bigint() / 1000000n)]))';
    return JSON.parse((await c.run(node, 'node', '-e', script)).output) as [number, number];
  };
  const skew = async () => {
    const [[wall, mono], [otherWall, otherMono]] = await Promise.all([
      clocks('worker-1'),
      clocks('worker-2'),
    ]);
    return { wall: (wall - otherWall) / 1000, mono: Math.abs(mono - otherMono) / 1000 };
  };
  expect(Math.abs((await skew()).wall)).toBeLessThan(2);
  const event = fault('clock-skew', ['worker-1'], { offsetMs: -90_000, ratePercent: 100 });
  await apply(c.cluster, event);
  const skewed = await skew();
  expect(skewed.wall).toBeGreaterThan(-92);
  expect(skewed.wall).toBeLessThan(-88);
  expect(skewed.mono).toBeLessThan(2);
  await undo(c.cluster, event);
  expect(Math.abs((await skew()).wall)).toBeLessThan(2);
});

test('a running process notices the skew too, not only new ones', async () => {
  const event = fault('clock-skew', ['worker-3'], { offsetMs: 60_000, ratePercent: 100 });
  const watcher = c.run(
    'worker-3',
    'node',
    '-e',
    `const t = Date.now(), m = performance.now(); setTimeout(() => console.log(Date.now() - t - (performance.now() - m)), 4000)`,
  );
  await new Promise((r) => setTimeout(r, 1000));
  await apply(c.cluster, event);
  expect(Math.round(Number((await watcher).output) / 1000)).toBe(60);
  await undo(c.cluster, event);
});

test('latency slows workers down, drop-connections cuts them off, and undo repairs both', async () => {
  expect((await c.query('worker-1', 'select 1')).ms).toBeLessThan(300);
  const slow = fault('latency', ['db'], { latencyMs: 800, jitterMs: 0, kilobytesPerSec: 50 });
  await apply(c.cluster, slow);
  expect((await c.query('worker-1', 'select 1')).ms).toBeGreaterThan(780);
  expect((await c.query('control', 'select 1')).ms).toBeLessThan(300);
  await undo(c.cluster, slow);
  expect((await c.query('worker-1', 'select 1')).ms).toBeLessThan(300);

  await apply(c.cluster, fault('drop-connections', ['db']));
  expect((await c.query('worker-1', 'select 1')).error).toBeDefined();
  expect((await c.query('control', 'select 1')).error).toBeUndefined();
  await undo(c.cluster, fault('drop-connections', ['db']));
  expect((await c.query('worker-1', 'select 1')).error).toBeUndefined();
});

test('a partition also cuts a worker off from the proxy', async () => {
  await apply(c.cluster, fault('partition', ['worker-2']));
  expect((await c.query('worker-2', 'select 1')).error).toBeDefined();
  await undo(c.cluster, fault('partition', ['worker-2']));
  expect((await c.query('worker-2', 'select 1')).error).toBeUndefined();
});

test('on a full disk the database cannot write, and afterwards it can and has lost nothing', async () => {
  await c.sql('db', 'create table filler (t text); insert into filler values (1)');
  await apply(c.cluster, fault('disk-full', ['db']));
  const { output } = await c.sql(
    'db',
    `insert into filler select repeat(md5(random()::text), 50) from generate_series(1, 50000)`,
  );
  expect(output).toMatch(/No space left|terminat|closed|recovery|connection/);
  await undo(c.cluster, fault('disk-full', ['db']));
  expect(
    (await c.sql('db', 'insert into filler values (2); select count(*) from filler')).output.trim(),
  ).toBe('2');
});

test('healAll undoes all of them at once', async () => {
  await apply(c.cluster, fault('clock-skew', ['worker-1'], { offsetMs: 50_000 }));
  await apply(c.cluster, fault('latency', ['db'], { latencyMs: 900 }));
  await apply(c.cluster, fault('drop-connections', ['db']));
  await apply(c.cluster, fault('disk-full', ['db']));
  await healAll(c.cluster);
  const { ms, error } = await c.query('worker-1', 'create table healed (x int)');
  expect(error).toBeUndefined();
  expect(ms).toBeLessThan(500);
  expect((await c.run('worker-1', 'ls', '/tmp/faultline-clock')).code).not.toBe(0);
});
