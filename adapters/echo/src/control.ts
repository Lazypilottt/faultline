import { serveControl } from '@faultline/adapter-kit';
import type { FinalState, JobSpec, WorkflowSpec } from '@faultline/protocol';
import { makePool, schema } from './db.ts';

const pool = makePool(20);

const insert = async (item: JobSpec | WorkflowSpec, job?: JobSpec) => {
  const result = await pool.query(
    `insert into echo_jobs (id, spec, dedup_key, priority, run_at)
     values ($1, $2, $3, $4, clock_timestamp() + $5 * interval '1 ms')
     on conflict do nothing`,
    [item.id, item, job?.dedupKey ?? null, job?.priority ?? 100, job?.delayMs ?? 0],
  );
  return { deduplicated: result.rowCount === 0 };
};

serveControl({
  describe: () => ({
    system: 'echo',
    version: '1',
    workloads: ['jobs', 'workflows'],
    options: ['delay', 'priority', 'retries', 'dedup', 'concurrencyLimit'],
    config: { concurrencyPerWorker: 4 },
  }),
  async setup(workload) {
    await pool.query(schema);
    const limit = workload.kind === 'jobs' ? workload.concurrencyLimit : undefined;
    await pool.query('insert into echo_settings values ($1)', [limit ?? null]);
  },
  enqueue: (job) => insert(job, job),
  startWorkflow: (workflow) => insert(workflow),
  async finalStates(items) {
    const { rows } = await pool.query<{ id: string; dedup_key: string | null; state: FinalState }>(
      'select id, dedup_key, state from echo_jobs where id = any($1) or dedup_key = any($2)',
      [items.map((i) => i.id), items.map((i) => ('dedupKey' in i ? i.dedupKey : null))],
    );
    const byId = new Map(rows.map((r) => [r.id, r.state]));
    const byKey = new Map(rows.map((r) => [r.dedup_key, r.state]));
    // A deduplicated job has no row of its own. It shares the fate of the one that kept the key.
    return new Map(
      items.map((item) => {
        const key = 'dedupKey' in item ? item.dedupKey : undefined;
        return [item.id, byId.get(item.id) ?? (key ? byKey.get(key) : undefined) ?? 'missing'];
      }),
    );
  },
  teardown: () => pool.end(),
});
