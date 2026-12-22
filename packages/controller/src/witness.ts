import type { LedgerRow } from '@faultline/protocol';
import { Client } from 'pg';

const effectsSql = `
select 'effect' as type, effect_id, job_or_step_id, kind, worker,
       extract(epoch from started_at)::float8 * 1000 as started_at,
       extract(epoch from finished_at)::float8 * 1000 as finished_at,
       attempt, payload_hash, outcome,
       mono_start::float8 as mono_start, mono_end::float8 as mono_end, data
from effects order by effects.started_at, effect_id`;

const observationsSql = `
select 'observation' as type, extract(epoch from at)::float8 * 1000 as at, worker, kind, job_or_step_id, data
from observations order by observation_id`;

/** Read the whole ledger, in witness time order. */
export async function exportLedger(port: number): Promise<LedgerRow[]> {
  const client = new Client({
    connectionString: `postgres://postgres:witness@127.0.0.1:${port}/postgres`,
    connectionTimeoutMillis: 10_000,
  });
  await client.connect();
  try {
    const effects = await client.query<LedgerRow>(effectsSql);
    const observations = await client.query<LedgerRow>(observationsSql);
    return [...effects.rows, ...observations.rows];
  } finally {
    await client.end();
  }
}
