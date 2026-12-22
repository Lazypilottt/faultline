import { errorText, guardWorker, runJob, sleep } from '@faultline/adapter-kit';
import type { JobSpec } from '@faultline/protocol';
import { Pool } from 'pg';

guardWorker();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
pool.on('error', (error) => console.error('idle connection lost:', error.message));

interface Row {
  id: string;
  spec: JobSpec;
}

async function runOne(): Promise<boolean> {
  // THE PLANTED BUG: there is no FOR UPDATE SKIP LOCKED here, so two workers
  // that poll at the same moment read the same job, and both of them run it.
  const { rows } = await pool.query<Row & { position: string }>(
    `select position, id, spec from jobs where state = 'pending' order by position limit 1`,
  );
  const row = rows[0];
  if (!row) return false;
  await pool.query(`update jobs set state = 'running' where position = $1`, [row.position]);
  await runJob(row.spec, 1);
  await pool.query(`update jobs set state = 'completed' where position = $1`, [row.position]);
  return true;
}

async function loop(): Promise<never> {
  for (;;) {
    const busy = await runOne().catch((error: unknown) => {
      if (!errorText(error).includes('does not exist')) console.error(errorText(error));
      return false;
    });
    if (!busy) await sleep(50);
  }
}

for (let i = 0; i < 8; i++) void loop();
