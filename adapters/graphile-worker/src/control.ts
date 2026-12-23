import { installedVersion, serveControl } from '@faultline/adapter-kit';
import type { FinalState } from '@faultline/protocol';
import { makeWorkerUtils, type WorkerUtils } from 'graphile-worker';
import { Pool } from 'pg';
import { config, connectionString, task } from './config.ts';

const pool = new Pool({ connectionString, max: 5 });
pool.on('error', (error) => console.error('idle connection lost:', error.message));
let utils: WorkerUtils;

/** Row IDs seen so far. The same one again means that a job was collapsed into an earlier one. */
const rows = new Set<string>();

serveControl({
  describe: () => ({
    system: 'graphile-worker',
    version: installedVersion('graphile-worker'),
    workloads: ['jobs'],
    options: ['delay', 'priority', 'retries', 'dedup'],
    config: { ...config, jobKeyMode: 'replace' },
  }),
  async setup() {
    utils = await makeWorkerUtils({ pgPool: pool });
    await utils.migrate();
  },
  async enqueue(job) {
    const added = await utils.addJob(task, job, {
      maxAttempts: job.maxAttempts,
      ...(job.priority && { priority: job.priority }),
      ...(job.delayMs && { runAt: new Date(Date.now() + job.delayMs) }),
      ...(job.dedupKey && { jobKey: job.dedupKey }),
    });
    const deduplicated = rows.has(added.id);
    rows.add(added.id);
    return { deduplicated, systemId: added.id };
  },
  async finalStates(items) {
    const { rows: left } = await pool.query<{ id: string; done: boolean }>(
      `select payload->>'id' as id, locked_at is null and attempts >= max_attempts as done
       from graphile_worker._private_jobs where payload->>'id' = any($1)`,
      [items.map((i) => i.id)],
    );
    const states = new Map<string, FinalState>(left.map((r) => [r.id, r.done ? 'failed' : 'pending']));
    // Completed jobs are deleted, so a job that is not there is reported as completed.
    return new Map(items.map((i) => [i.id, states.get(i.id) ?? 'completed']));
  },
  async teardown() {
    await utils.release();
    await pool.end();
  },
});
