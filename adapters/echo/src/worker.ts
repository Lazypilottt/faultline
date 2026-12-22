import {
  errorText,
  guardWorker,
  observe,
  runJob,
  runStep,
  sleep,
  workflowDone,
} from '@faultline/adapter-kit';
import type { JobSpec, WorkflowSpec } from '@faultline/protocol';
import type { PoolClient } from 'pg';
import { makePool } from './db.ts';

guardWorker();
const pool = makePool(4);

interface Row {
  id: string;
  spec: JobSpec | WorkflowSpec;
  attempts: number;
}

/** Take one of `limit` advisory-lock slots, held until the transaction ends. */
async function takeSlot(client: PoolClient, limit: number): Promise<boolean> {
  for (let slot = 1; slot <= limit; slot++) {
    const { rows } = await client.query<{ ok: boolean }>('select pg_try_advisory_xact_lock($1) as ok', [
      slot,
    ]);
    if (rows[0]?.ok) return true;
  }
  return false;
}

/** Run one job. Returns false if there was nothing to do. */
async function runOne(client: PoolClient): Promise<boolean> {
  const settings = await client.query<{ concurrency_limit: number | null }>('select * from echo_settings');
  if (settings.rows.length === 0) return false;
  const limit = settings.rows[0]!.concurrency_limit;
  if (limit !== null && !(await takeSlot(client, limit))) return false;

  const { rows } = await client.query<Row>(
    `select id, spec, attempts from echo_jobs where state = 'pending' and run_at <= clock_timestamp()
     order by priority, run_at limit 1 for update skip locked`,
  );
  const row = rows[0];
  if (!row) return false;

  const attempt = row.attempts + 1;
  let state = 'completed';
  if ('steps' in row.spec) {
    for (let step = 1; step <= row.spec.steps; step++) await runStep(row.spec, step, attempt);
    workflowDone(row.spec);
  } else {
    try {
      await runJob(row.spec, attempt);
    } catch {
      state = attempt >= row.spec.maxAttempts ? 'failed' : 'pending';
    }
  }
  await client.query('update echo_jobs set state = $2, attempts = $3 where id = $1', [
    row.id,
    state,
    attempt,
  ]);
  return true;
}

async function loop(): Promise<never> {
  for (;;) {
    let busy = false;
    try {
      const client = await pool.connect();
      try {
        await client.query('begin');
        busy = await runOne(client);
        await client.query('commit');
        client.release();
      } catch (error) {
        client.release(true);
        throw error;
      }
    } catch (error) {
      // Before setup runs there is no schema yet, which is not worth logging.
      if (!errorText(error).includes('does not exist')) console.error('worker loop:', errorText(error));
      await sleep(500);
    }
    if (!busy) await sleep(100);
  }
}

/** Report once a second whether the database answers. The partition test reads this. */
async function probe(): Promise<never> {
  const client = makePool(1);
  for (;;) {
    let reachable = true;
    try {
      await Promise.race([
        client.query('select 1'),
        sleep(800).then(() => {
          throw new Error('timeout');
        }),
      ]);
    } catch {
      reachable = false;
    }
    await observe('db_probe', null, { reachable });
    await sleep(1000);
  }
}

void probe();
for (let i = 0; i < 4; i++) void loop();
