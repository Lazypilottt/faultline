import { z } from 'zod';
import { Rng } from './rng.ts';

export const jobSpec = z.object({
  id: z.string(),
  /** How long the job's side effect takes. */
  durationMs: z.number().int().nonnegative(),
  /** Earliest start, relative to the moment of enqueueing. */
  delayMs: z.number().int().positive().optional(),
  /** 1 is most urgent. Adapters translate this to the system's own scale. */
  priority: z.number().int().positive().optional(),
  /** Total attempts allowed, including the first. */
  maxAttempts: z.number().int().positive(),
  /** The job throws on purpose on this many attempts. If that is all of them, it must end up failed. */
  failFirst: z.number().int().nonnegative(),
  /** Jobs sharing a key should be collapsed into one. */
  dedupKey: z.string().optional(),
});
export type JobSpec = z.infer<typeof jobSpec>;

export const jobsWorkload = z.object({
  kind: z.literal('jobs'),
  ratePerSec: z.number().positive(),
  /** At most this many jobs running at once across all workers. */
  concurrencyLimit: z.number().int().positive().optional(),
  jobs: z.array(jobSpec),
});
export type JobsWorkload = z.infer<typeof jobsWorkload>;

export const workflowSpec = z.object({
  id: z.string(),
  steps: z.number().int().positive(),
  stepDurationMs: z.number().int().nonnegative(),
  /** Ask for the same workflow ID twice, to test start deduplication. */
  startTwice: z.boolean(),
});
export type WorkflowSpec = z.infer<typeof workflowSpec>;

export const workflowsWorkload = z.object({
  kind: z.literal('workflows'),
  ratePerSec: z.number().positive(),
  workflows: z.array(workflowSpec),
});
export type WorkflowsWorkload = z.infer<typeof workflowsWorkload>;

export const workload = z.discriminatedUnion('kind', [jobsWorkload, workflowsWorkload]);
export type Workload = z.infer<typeof workload>;
export type WorkloadKind = Workload['kind'];

export const jobOptions = ['delay', 'priority', 'retries', 'dedup', 'concurrencyLimit'] as const;
export type JobOption = (typeof jobOptions)[number];

export interface WorkloadParams {
  kind: WorkloadKind;
  seed: number;
  ratePerSec: number;
  durationMs: number;
  /** Which job options to mix in. Unsupported ones must be filtered out first. */
  options: readonly JobOption[];
  jobDurationMs?: number;
  concurrencyLimit?: number;
  steps?: number;
}

export function generateWorkload(p: WorkloadParams): Workload {
  const rng = new Rng(p.seed, 'workload');
  const count = Math.max(1, Math.round((p.ratePerSec * p.durationMs) / 1000));
  const has = (o: JobOption) => p.options.includes(o);
  const jitter = (ms: number) => rng.int(Math.floor(ms / 2), Math.ceil(ms * 1.5));

  switch (p.kind) {
    case 'jobs': {
      const jobs: JobSpec[] = [];
      for (let i = 0; i < count; i++) {
        const job: JobSpec = {
          id: `job-${i}`,
          durationMs: jitter(p.jobDurationMs ?? 200),
          maxAttempts: 1,
          failFirst: 0,
        };
        // Draw every number even when an option is off, so that turning one
        // option on does not reshuffle the rest of the workload.
        const [delay, delayMs, urgent, priority, fails, dup] = [
          rng.chance(0.2),
          rng.int(500, 5000),
          rng.chance(0.2),
          rng.int(1, 5),
          rng.chance(0.2) ? rng.int(1, 4) : 0,
          rng.chance(0.1),
        ];
        if (has('delay') && delay) job.delayMs = delayMs;
        if (has('priority') && urgent) job.priority = priority;
        if (has('retries')) {
          job.maxAttempts = 4;
          job.failFirst = fails;
        }
        // Reuse the key of a recent job, so the two overlap in time.
        const previous = jobs[i - 1];
        if (has('dedup') && dup && previous) {
          previous.dedupKey ??= `key-${previous.id}`;
          job.dedupKey = previous.dedupKey;
        }
        jobs.push(job);
      }
      return {
        kind: 'jobs',
        ratePerSec: p.ratePerSec,
        ...(has('concurrencyLimit') && p.concurrencyLimit ? { concurrencyLimit: p.concurrencyLimit } : {}),
        jobs,
      };
    }
    case 'workflows':
      return {
        kind: 'workflows',
        ratePerSec: p.ratePerSec,
        workflows: Array.from({ length: count }, (_, i) => ({
          id: `wf-${i}`,
          steps: p.steps ?? 5,
          stepDurationMs: jitter(p.jobDurationMs ?? 200),
          startTwice: rng.chance(0.1),
        })),
      };
  }
}
