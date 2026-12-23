import { installedVersion, serveControl } from '@faultline/adapter-kit';
import type { FinalState } from '@faultline/protocol';
import { Pool } from 'pg';
import { PgBoss } from 'pg-boss';
import { config, databaseUrl, dedupQueue, queue, uuidFor } from './config.ts';

const boss = new PgBoss(databaseUrl);
boss.on('error', (error) => console.error('pg-boss:', error.message));
const pool = new Pool({ connectionString: databaseUrl, max: 2 });
pool.on('error', (error) => console.error('idle connection lost:', error.message));

const states: Record<string, FinalState> = {
  created: 'pending',
  retry: 'pending',
  active: 'pending',
  completed: 'completed',
  cancelled: 'failed',
  failed: 'failed',
};
let limited = false;

serveControl({
  describe: () => ({
    system: 'pg-boss',
    version: installedVersion('pg-boss'),
    workloads: ['jobs'],
    options: ['delay', 'priority', 'retries', 'dedup', 'concurrencyLimit'],
    config: { ...config },
  }),
  async setup(workload) {
    limited = workload.kind === 'jobs' && workload.concurrencyLimit !== undefined;
    if (limited && workload.kind === 'jobs' && workload.jobs.some((j) => j.dedupKey)) {
      // Deduplicated jobs live in a second queue, and group limits count per queue.
      throw new Error('pg-boss cannot combine the dedup and concurrencyLimit options');
    }
    await boss.start();
    const options = {
      heartbeatSeconds: config.heartbeatSeconds,
      expireInSeconds: config.expireInSeconds,
      retryDelay: config.retryDelay,
    };
    await boss.createQueue(queue, options);
    await boss.createQueue(dedupQueue, { ...options, policy: 'exclusive' });
    // The workers wait for this row, because the limit is an option of `work()`.
    await pool.query('create table if not exists faultline_settings (concurrency_limit int)');
    await pool.query('insert into faultline_settings values ($1)', [
      workload.kind === 'jobs' ? (workload.concurrencyLimit ?? null) : null,
    ]);
  },
  async enqueue(job) {
    const id = await boss.send(job.dedupKey ? dedupQueue : queue, job, {
      id: uuidFor(job.id),
      retryLimit: job.maxAttempts - 1,
      // pg-boss runs higher numbers first, the reverse of the workload's scale.
      ...(job.priority && { priority: 10 - job.priority }),
      ...(job.delayMs && { startAfter: new Date(Date.now() + job.delayMs) }),
      ...(job.dedupKey && { singletonKey: job.dedupKey }),
      ...(limited && { group: { id: 'all' } }),
    });
    return id === null ? { deduplicated: true } : { deduplicated: false, systemId: id };
  },
  async finalStates(items) {
    const { rows } = await pool.query<{ id: string; key: string | null; state: string }>(
      `select id, singleton_key as key, state::text from pgboss.job
       where name = any($1) and (id = any($2) or singleton_key = any($3))`,
      [
        [queue, dedupQueue],
        items.map((i) => uuidFor(i.id)),
        items.map((i) => ('dedupKey' in i ? i.dedupKey : null)),
      ],
    );
    const byId = new Map(rows.map((r) => [r.id, states[r.state]]));
    const byKey = new Map(rows.map((r) => [r.key, states[r.state]]));
    return new Map(
      items.map((item) => {
        const key = 'dedupKey' in item ? item.dedupKey : undefined;
        return [item.id, byId.get(uuidFor(item.id)) ?? (key ? byKey.get(key) : undefined) ?? 'missing'];
      }),
    );
  },
  async teardown() {
    await boss.stop({ graceful: false });
    await pool.end();
  },
});
