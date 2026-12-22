import { serveControl } from '@faultline/adapter-kit';
import type { FinalState } from '@faultline/protocol';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 20 });
pool.on('error', (error) => console.error('idle connection lost:', error.message));

serveControl({
  describe: () => ({ system: 'no-lock-queue', version: '1', workloads: ['jobs'], options: [], config: {} }),
  async setup() {
    await pool.query(`create table jobs (
      position bigint generated always as identity primary key,
      id text unique not null, spec jsonb not null, state text not null default 'pending')`);
  },
  async enqueue(job) {
    await pool.query('insert into jobs (id, spec) values ($1, $2)', [job.id, job]);
    return {};
  },
  async finalStates(items) {
    const { rows } = await pool.query<{ id: string; state: FinalState }>('select id, state from jobs');
    const states = new Map(rows.map((r) => [r.id, r.state === ('running' as string) ? 'pending' : r.state]));
    return new Map(items.map((i) => [i.id, states.get(i.id) ?? 'missing']));
  },
  teardown: () => pool.end(),
});
