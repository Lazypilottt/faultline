import {
  Rng,
  type EffectRow,
  type FinalState,
  type HistoryEvent,
  type JobSpec,
  type LedgerRow,
} from '@faultline/protocol';
import * as fc from 'fast-check';

/**
 * Builds the history a correct system would leave behind. Jobs are played
 * through a fixed number of slots, so the concurrency limit holds by
 * construction, and crashes, retries, delays, deduplication and requests with
 * unknown outcomes are all mixed in.
 */
export interface Synthetic {
  history: HistoryEvent[];
  effects: EffectRow[];
  jobs: Map<string, { spec: JobSpec; acknowledged: boolean; suppressed: boolean; dueUs: number }>;
  limit: number;
  rng: Rng;
}

const ms = 1000;
let effectCounter = 0;

export function effect(id: string, attempt: number, start: number, end: number | null, more = {}): EffectRow {
  return {
    type: 'effect',
    effect_id: `e${effectCounter++}`,
    job_or_step_id: id,
    kind: 'job',
    worker: 'worker-1',
    started_at: start / ms,
    finished_at: end === null ? null : end / ms,
    attempt,
    payload_hash: '0',
    outcome: end === null ? null : 'ok',
    mono_start: start,
    mono_end: end,
    data: null,
    ...more,
  };
}

export function event(
  op: HistoryEvent['op'],
  phase: HistoryEvent['phase'],
  id: string,
  mono: number,
  data: Record<string, unknown> = {},
): HistoryEvent {
  return { op, phase, id, mono, wall: mono / ms, node: 'control', data };
}

export function correctRun(seed: number, count: number): Synthetic {
  const rng = new Rng(seed, 'synthetic');
  const limit = rng.int(1, 4);
  const slots = Array.from({ length: limit }, () => 0);
  const out: Synthetic = { history: [], effects: [], jobs: new Map(), limit, rng };
  const finals: [string, FinalState][] = [];
  out.history.push(event('marker', 'ok', 'workload', 0, { concurrencyLimit: limit }));

  let previous: { spec: JobSpec; doneUs: number; ran: boolean } | undefined;
  for (let i = 0; i < count; i++) {
    const id = `job-${i}`;
    const sent = i * 50 * ms;
    const answered = sent + rng.int(1, 5) * ms;
    const spec: JobSpec = {
      id,
      durationMs: rng.int(1, 200),
      maxAttempts: rng.int(1, 4),
      failFirst: rng.chance(0.3) ? rng.int(1, 4) : 0,
    };
    if (rng.chance(0.3)) spec.delayMs = rng.int(1, 2000);
    if (previous && !previous.spec.dedupKey && rng.chance(0.2)) {
      previous.spec.dedupKey = `key-${i}`;
      spec.dedupKey = `key-${i}`;
    }
    const suppressed = spec.dedupKey !== undefined && previous!.ran && answered < previous!.doneUs;
    // Lost answers happen only to independent jobs here, which keeps the bookkeeping simple.
    const answer = spec.dedupKey ? 'ok' : rng.pick(['ok', 'ok', 'ok', 'ok', 'fail', 'info'] as const);
    const taken = answer === 'ok' || (answer === 'info' && rng.chance(0.5));
    const tells = rng.chance(0.5);

    out.history.push(event('enqueue', 'invoke', id, sent, { spec }));
    out.history.push(
      event('enqueue', answer, id, answered, suppressed && tells ? { deduplicated: true } : {}),
    );
    const dueUs = sent + (spec.delayMs ?? 0) * ms;
    out.jobs.set(id, { spec, acknowledged: answer === 'ok', suppressed, dueUs });

    let doneUs = 0;
    if (taken && !suppressed) {
      let ready = Math.max(answered, dueUs);
      let state: FinalState = 'failed';
      for (let attempt = 1; attempt <= spec.maxAttempts;) {
        const slot = slots.indexOf(Math.min(...slots));
        const start = Math.max(ready, slots[slot]!) + rng.int(0, 5) * ms;
        const end = start + spec.durationMs * ms;
        const worker = `worker-${slot + 1}`;
        slots[slot] = end;
        ready = end;
        // A crash leaves an unfinished effect and does not use up an attempt.
        if (rng.chance(0.1)) {
          out.effects.push(effect(id, attempt, start, null, { worker }));
          continue;
        }
        const outcome = attempt <= spec.failFirst ? 'error' : 'ok';
        out.effects.push(effect(id, attempt, start, end, { worker, outcome }));
        doneUs = end;
        if (outcome === 'ok') {
          state = 'completed';
          break;
        }
        attempt++;
      }
      finals.push([id, state]);
    } else if (answer !== 'fail') {
      finals.push([id, suppressed ? rng.pick(['completed', 'missing'] as const) : 'missing']);
    }
    previous = { spec, doneUs, ran: taken && !suppressed };
  }
  const end = Math.max(...slots, count * 50 * ms) + 1;
  for (const [id, state] of finals) out.history.push(event('final', 'ok', id, end, { state }));
  return out;
}

export const ledgerOf = (s: Synthetic): LedgerRow[] =>
  [...s.effects].sort((a, b) => a.started_at - b.started_at);

export const completed = (s: Synthetic, id: string) =>
  s.effects.filter((e) => e.job_or_step_id === id && e.outcome === 'ok');

export const setFinal = (s: Synthetic, id: string, state: FinalState) => {
  s.history.find((e) => e.op === 'final' && e.id === id)!.data = { state };
};

export const anyRun = fc
  .record({ seed: fc.nat(), count: fc.integer({ min: 1, max: 25 }) })
  .map(({ seed, count }) => correctRun(seed, count))
  // Print the seed and size on failure, not thousands of events.
  .map((s) => Object.assign(s, { toString: () => `run with ${s.jobs.size} jobs, limit ${s.limit}` }));
