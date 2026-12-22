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
  const { rows } = await pool.query<Row>(
    // THE PLANTED BUG: the job is marked completed here, before it has run.
    // If the worker dies while running it, nobody will ever pick it up again.
    `update jobs set state = 'completed' where position = (
       select position from jobs where state = 'pending' order by position limit 1 for update skip locked
     ) returning id, spec`,
  );
  if (!rows[0]) return false;
  await runJob(rows[0].spec, 1);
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
