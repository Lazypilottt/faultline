import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FaultEvent, FaultType } from '@faultline/protocol';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { findAdapter } from '../src/adapters.ts';
import { Cluster } from '../src/cluster.ts';
import { connect, exec } from '../src/docker.ts';
import { ensureImage } from '../src/images.ts';
import { apply, faultTarget, healAll, undo } from '../src/nemesis/actions.ts';
import { Nemesis } from '../src/nemesis/index.ts';

let cluster: Cluster;
const runDir = mkdtempSync(join(tmpdir(), 'faultline-'));

beforeAll(async () => {
  const docker = await connect();
  const adapter = findAdapter('echo');
  cluster = new Cluster({
    docker,
    adapter,
    runDir,
    runId: `test-nemesis-${process.pid}`,
    image: await ensureImage(docker, adapter),
    faultTypes: new Set(['kill', 'restart-db']),
  });
  await cluster.plan();
  await cluster.up();
});
afterAll(async () => {
  await cluster?.down();
  rmSync(runDir, { recursive: true, force: true });
});

const fault = (type: FaultType, ...targets: string[]): FaultEvent => ({
  id: 'fault-1',
  type,
  targets,
  at: 0,
  durationMs: 500,
});
const state = async (name: string) => (await (await cluster.container(name)).inspect()).State;
const run = async (name: string, script: string) => exec(await cluster.container(name), ['sh', '-c', script]);
const processStates = async (name: string) =>
  (await run(name, 'ps -A -o stat=,comm= | grep MainThread || ps -A -o stat=,comm= | grep node')).output;
/** "connected", or how the connection failed. */
const dial = async (from: string, host: string, port: number) => {
  const js = `const end=(m)=>{console.log(m);process.exit()};require('net').connect(${port},'${host}',()=>end('connected')).on('error',(e)=>end(e.code));setTimeout(()=>end('timeout'),1500)`;
  return (await exec(await cluster.container(from), ['node', '-e', js])).output.trim();
};
const reaches = async (from: string, host: string, port: number) =>
  (await dial(from, host, port)) === 'connected';

describe('against a live cluster', () => {
  test('kill stops the container, and undo starts it again', async () => {
    const before = await state('worker-1');
    await apply(cluster, fault('kill', 'worker-1'));
    expect(await state('worker-1')).toMatchObject({ Running: false, ExitCode: 137 });
    expect((await state('worker-2')).Running).toBe(true);
    await undo(cluster, fault('kill', 'worker-1'));
    const after = await state('worker-1');
    expect(after.Running).toBe(true);
    expect(after.StartedAt).not.toBe(before.StartedAt);
  });

  test('pause stops every process, and undo resumes them', async () => {
    await apply(cluster, fault('pause', 'worker-1'));
    expect(await processStates('worker-1')).toMatch(/^T/);
    expect(await processStates('worker-2')).toMatch(/^[SR]/);
    await undo(cluster, fault('pause', 'worker-1'));
    expect(await processStates('worker-1')).toMatch(/^[SR]/);
  });

  test('a partitioned worker loses the database but not the witness, and others are unaffected', async () => {
    await apply(cluster, fault('partition', 'worker-1', 'worker-2'));
    const probe = () =>
      Promise.all([
        reaches('worker-1', 'db', 5432),
        reaches('worker-2', 'db', 5432),
        reaches('worker-3', 'db', 5432),
        reaches('worker-1', 'witness', 5432),
      ]);
    expect(await probe()).toEqual([false, false, true, true]);
    await undo(cluster, fault('partition', 'worker-1', 'worker-2'));
    expect(await probe()).toEqual([true, true, true, true]);
  });

  test.each(['restart-db', 'kill'] as const)(
    '%s takes the database down but not its address, and undo waits until it answers',
    async (type) => {
      const pid = async () => (await run('db', 'cat /tmp/faultline-pid')).output;
      const before = await pid();
      await apply(cluster, fault(type, 'db'));
      expect((await state('db')).Running).toBe(true);
      // What clients see when a database restarts. Without its container, the name would be gone too.
      expect(await dial('worker-3', 'db', 5432)).toBe('ECONNREFUSED');
      await undo(cluster, fault(type, 'db'));
      expect(await reaches('worker-3', 'db', 5432)).toBe(true);
      expect(await pid()).not.toBe(before);
      const log = (await run('db', 'pg_controldata /var/lib/postgresql/data')).output;
      expect(log).toMatch(/Database cluster state:\s+in production/);
    },
  );

  test('healAll repairs any mix of leftover faults and can be repeated', async () => {
    await apply(cluster, fault('partition', 'worker-1'));
    await apply(cluster, fault('pause', 'worker-2'));
    await apply(cluster, fault('kill', 'worker-3'));
    await apply(cluster, fault('restart-db', 'db'));
    await healAll(cluster);
    await healAll(cluster);
    for (const name of ['worker-1', 'worker-2', 'worker-3']) {
      expect(await reaches(name, 'db', 5432)).toBe(true);
      expect(await processStates(name)).not.toMatch(/^T/m);
    }
  });

  test('the nemesis log holds each apply and undo with its outcome', async () => {
    const nemesis = new Nemesis(cluster);
    await nemesis.run([
      { ...fault('pause', 'worker-1'), id: 'a' },
      { ...fault('partition', 'worker-2'), id: 'b' },
    ]);
    for (const id of ['a', 'b']) {
      const seen = nemesis.log.filter((e) => e.id === id).map((e) => `${String(e.data?.action)} ${e.phase}`);
      expect(seen).toEqual(['apply invoke', 'apply ok', 'undo invoke', 'undo ok']);
    }
    expect(nemesis.problems).toEqual([]);
  });
});

describe('the nemesis refuses', () => {
  test.each(['witness', 'control'])('the %s node', async (name) => {
    await expect(faultTarget(cluster, name)).rejects.toThrow('refuses to touch');
    for (const type of ['kill', 'pause', 'partition', 'restart-db'] as const) {
      await expect(apply(cluster, fault(type, name))).rejects.toThrow('refuses to touch');
    }
    expect((await state(name)).Running).toBe(true);
  });

  test('containers of another run, and containers that are not ours', async () => {
    const create = (labels: Record<string, string>) =>
      cluster.docker.createContainer({ Image: 'postgres:16-alpine', Cmd: ['sleep', '60'], Labels: labels });
    const service = { 'com.docker.compose.service': 'stranger', 'faultline.role': 'worker' };
    const others = [await create(service), await create({ ...service, 'faultline.run': 'someone-else' })];
    try {
      await expect(apply(cluster, fault('kill', 'stranger'))).rejects.toThrow('found 0');
    } finally {
      await Promise.all(others.map((c) => c.remove({ force: true })));
    }
  });

  test.each([
    ['shares a PID namespace', { PidMode: 'host' }],
    ['shares a network namespace', { NetworkMode: 'host' }],
    ['is privileged', { Privileged: true }],
  ])('a container that %s', async (why, HostConfig) => {
    // Created but never started: the check must not depend on it running.
    const container = await cluster.docker.createContainer({
      Image: 'postgres:16-alpine',
      Labels: {
        'com.docker.compose.service': 'unsafe',
        'faultline.role': 'worker',
        'faultline.run': cluster.runId,
      },
      HostConfig,
    });
    try {
      await expect(apply(cluster, fault('kill', 'unsafe'))).rejects.toThrow(why);
    } finally {
      await container.remove({ force: true });
    }
  });
});
