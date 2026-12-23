import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { monoUs, node, witnessUrl } from './env.ts';

let pool: Pool | undefined;

function db(): Pool {
  if (!pool) {
    pool = new Pool({ connectionString: witnessUrl(), max: 20 });
    pool.on('error', (error) => console.error('witness connection lost:', error.message));
  }
  return pool;
}

export async function closeWitness(): Promise<void> {
  await pool?.end();
  pool = undefined;
}

export interface EffectInput {
  id: string;
  kind: string;
  attempt: number;
  payload: unknown;
  data?: Record<string, unknown>;
  /** Who did it, if not this node. */
  worker?: string;
}

/** Thrown by a job that fails on purpose. */
export class PlannedFailure extends Error {
  constructor(id: string, attempt: number) {
    super(`planned failure of ${id} on attempt ${attempt}`);
    this.name = 'PlannedFailure';
  }
}

/**
 * Run `body` as a recorded side effect.
 *
 * The start row is committed before the body runs and the finish row before the
 * system hears that the job is done. The recorded interval therefore contains
 * the real one, and ends before any correct successor could begin.
 */
export async function effect<T>(input: EffectInput, body: () => Promise<T>): Promise<T> {
  const effectId = randomUUID();
  const hash = createHash('sha256').update(JSON.stringify(input.payload)).digest('hex').slice(0, 16);
  await db().query(
    `insert into effects (effect_id, job_or_step_id, kind, worker, attempt, payload_hash, mono_start, data)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      effectId,
      input.id,
      input.kind,
      input.worker ?? node(),
      input.attempt,
      hash,
      monoUs(),
      input.data ?? null,
    ],
  );
  const finish = (outcome: 'ok' | 'error') =>
    db().query(
      `update effects set finished_at = clock_timestamp(), mono_end = $2, outcome = $3 where effect_id = $1`,
      [effectId, monoUs(), outcome],
    );
  let result: T;
  try {
    result = await body();
  } catch (error) {
    await finish('error');
    throw error;
  }
  await finish('ok');
  return result;
}

export async function observe(
  kind: string,
  id: string | null,
  data?: Record<string, unknown>,
): Promise<void> {
  await db().query('insert into observations (worker, kind, job_or_step_id, data) values ($1, $2, $3, $4)', [
    node(),
    kind,
    id,
    data ?? null,
  ]);
}
