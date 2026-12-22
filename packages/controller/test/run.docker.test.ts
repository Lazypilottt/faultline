import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { faultEvent, historyEvent, ledgerRow, parseJsonl } from '@faultline/protocol';
import { expect, test } from 'vitest';
import { byRun, connect } from '../src/docker.ts';
import { repoRoot, sleep } from '../src/util.ts';

const start = (...args: string[]) => {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', 'packages/controller/src/cli.ts', 'run', '--system', 'echo', ...args],
    { cwd: repoRoot },
  );
  let output = '';
  child.stdout.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr.on('data', (d: Buffer) => (output += d.toString()));
  const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
  return { child, exited, output: () => output };
};
const runIdIn = (text: string) => /echo-\d{12}-\w{4}/.exec(text)?.[0];

async function leftovers(runId: string): Promise<number> {
  const docker = await connect();
  const filters = byRun(runId);
  const [containers, networks, volumes] = await Promise.all([
    docker.listContainers({ all: true, filters }),
    docker.listNetworks({ filters }),
    docker.listVolumes({ filters }),
  ]);
  return containers.length + networks.length + (volumes.Volumes ?? []).length;
}

test('a run records matching history and ledger files and leaves nothing behind', async () => {
  const p = start('--duration', '10s', '--faults', 'kill', '--seed', '5');
  expect(await p.exited, p.output()).toBe(0);
  const runId = runIdIn(p.output())!;
  const dir = join(repoRoot, 'runs', runId);
  const read = (name: string) => readFileSync(join(dir, name), 'utf8');

  const history = parseJsonl(read('history.jsonl'), historyEvent);
  const ledger = parseJsonl(read('ledger.jsonl'), ledgerRow);
  expect(parseJsonl(read('faults.jsonl'), faultEvent)).toHaveLength(1);

  const enqueued = new Set(history.filter((e) => e.op === 'enqueue').map((e) => e.id));
  const effects = ledger.filter((r) => r.type === 'effect');
  expect(enqueued.size).toBe(100);
  expect(effects.length).toBeGreaterThan(80);
  for (const e of effects) expect(enqueued).toContain(e.job_or_step_id);

  const completions = history.filter((e) => e.op === 'complete').map((e) => `${e.id}#${e.node}`);
  const finished = effects.filter((e) => e.outcome === 'ok').map((e) => `${e.job_or_step_id}#${e.worker}`);
  // Every completion the worker logged has an effect. The reverse can miss one that a kill cut off.
  expect(finished).toEqual(expect.arrayContaining(completions));

  const monos = history.map((e) => e.mono);
  expect(monos).toEqual([...monos].sort((a, b) => a - b));
  expect(existsSync(join(dir, 'logs', 'worker-1.log'))).toBe(true);
  expect(await leftovers(runId)).toBe(0);
  rmSync(dir, { recursive: true });
});

test('Ctrl-C in the middle of a run removes the cluster', async () => {
  const p = start('--duration', '5m', '--faults', 'kill,partition,pause', '--intensity', '30');
  while (!p.output().includes('running jobs') && p.child.exitCode === null) await sleep(200);
  const runId = runIdIn(p.output())!;
  expect(await leftovers(runId)).toBeGreaterThan(0);
  await sleep(3000);
  p.child.kill('SIGINT');
  expect(await p.exited, p.output()).toBe(130);
  expect(await leftovers(runId)).toBe(0);
  rmSync(join(repoRoot, 'runs', runId), { recursive: true });
});
