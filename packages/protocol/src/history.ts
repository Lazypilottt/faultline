import { z } from 'zod';

/**
 * What happened. `enqueue` and `start_workflow` are requests made to the system.
 * `start`, `complete` and `fail` are what a worker saw while running a job or step.
 * `final` is the state the system itself reports after the run has drained.
 */
export const operation = z.enum([
  'enqueue',
  'start_workflow',
  'start',
  'step',
  'ack',
  'retry',
  'fail',
  'complete',
  'final',
  'fault',
  'marker',
]);
export type Operation = z.infer<typeof operation>;

/**
 * Jepsen's convention. `invoke` begins a request; `ok` means it definitely
 * happened, `fail` that it definitely did not, and `info` that nobody knows.
 */
export const phase = z.enum(['invoke', 'ok', 'fail', 'info']);
export type Phase = z.infer<typeof phase>;

export const finalState = z.enum(['completed', 'failed', 'pending', 'missing', 'unknown']);
export type FinalState = z.infer<typeof finalState>;

export const historyEvent = z.object({
  op: operation,
  phase,
  /** Job ID, workflow ID, `<workflow>/<step>`, or fault ID. */
  id: z.string(),
  node: z.string(),
  /** The node's own wall clock, in ms. Clock-skew faults change this. */
  wall: z.number(),
  /** CLOCK_MONOTONIC, in µs. All containers on one host share it. */
  mono: z.number(),
  attempt: z.number().int().positive().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type HistoryEvent = z.infer<typeof historyEvent>;

export const effectRow = z.object({
  type: z.literal('effect'),
  effect_id: z.string(),
  job_or_step_id: z.string(),
  kind: z.string(),
  worker: z.string(),
  /** Witness database time, ms. */
  started_at: z.number(),
  finished_at: z.number().nullable(),
  attempt: z.number().int(),
  payload_hash: z.string(),
  /** `ok`, `error` for a deliberate failure, or null if it never finished. */
  outcome: z.enum(['ok', 'error']).nullable(),
  mono_start: z.number(),
  mono_end: z.number().nullable(),
  data: z.record(z.string(), z.unknown()).nullable(),
});
export type EffectRow = z.infer<typeof effectRow>;

export const observationRow = z.object({
  type: z.literal('observation'),
  at: z.number(),
  worker: z.string(),
  kind: z.string(),
  job_or_step_id: z.string().nullable(),
  data: z.record(z.string(), z.unknown()).nullable(),
});
export type ObservationRow = z.infer<typeof observationRow>;

export const ledgerRow = z.discriminatedUnion('type', [effectRow, observationRow]);
export type LedgerRow = z.infer<typeof ledgerRow>;

export function parseJsonl<T>(text: string, schema: z.ZodType<T>): T[] {
  const out: T[] = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (line.trim() === '') return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      throw new Error(`line ${i + 1} is not valid JSON`, { cause: error });
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new Error(`line ${i + 1}: ${z.prettifyError(parsed.error)}`);
    out.push(parsed.data);
  });
  return out;
}

export function toJsonl(rows: readonly unknown[]): string {
  return rows.map((row) => `${JSON.stringify(row)}\n`).join('');
}
