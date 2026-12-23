import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FaultEvent, FaultType } from '@faultline/protocol';
import { afterAll, beforeAll } from 'vitest';
import { findAdapter } from '../src/adapters.ts';
import { Cluster } from '../src/cluster.ts';
import { connect, exec } from '../src/docker.ts';
import { ensureImage } from '../src/images.ts';

/** For tests: an Echo cluster with whatever the given faults need. */
export function clusterWith(name: string, ...types: FaultType[]) {
  const runDir = mkdtempSync(join(tmpdir(), 'faultline-'));
  let cluster: Cluster;
  beforeAll(async () => {
    const docker = await connect();
    const adapter = findAdapter('echo');
    const image = await ensureImage(docker, adapter);
    const runId = `test-${name}-${process.pid}`;
    cluster = new Cluster({ docker, adapter, runDir, runId, image, faultTypes: new Set(types) });
    await cluster.plan();
    await cluster.up();
  });
  afterAll(async () => {
    await cluster?.down();
    rmSync(runDir, { recursive: true, force: true });
  });
  const run = async (node: string, ...cmd: string[]) => exec(await cluster.container(node), cmd);
  return {
    get cluster() {
      return cluster;
    },
    run,
    sql: (node: string, query: string) => run(node, 'psql', '-U', 'postgres', '-Atqc', query),
    /** Run a query from a client's point of view. Gives its result and how long it took. */
    async query(node: string, text: string): Promise<{ ms: number; value?: string; error?: string }> {
      const script = `
        const { Client } = require('pg');
        (async () => {
          const c = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 8000 });
          c.on('error', () => {});
          let ms = 0;
          try {
            await c.connect();
            const t = performance.now();
            const { rows } = await c.query(process.argv[1]);
            ms = performance.now() - t;
            console.log(JSON.stringify({ ms, value: Object.values(rows[0] ?? {})[0] }));
          } catch (e) { console.log(JSON.stringify({ ms, error: e.message })); }
          process.exit();
        })();`;
      return JSON.parse((await run(node, 'node', '-e', script, text)).output) as { ms: number };
    },
  };
}

export const fault = (type: FaultType, targets: string[], params?: Record<string, number>): FaultEvent => ({
  id: 'fault-1',
  type,
  targets,
  at: 0,
  durationMs: 500,
  ...(params && { params }),
});
