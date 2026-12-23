import { createHash } from 'node:crypto';

export const databaseUrl = process.env.DATABASE_URL!;

/** Ordinary jobs. */
export const queue = 'jobs';
/**
 * Jobs with a deduplication key. The `exclusive` policy allows one queued or
 * active job per key, and treats jobs without a key as sharing one, so those
 * need a queue of their own.
 */
export const dedupQueue = 'jobs-dedup';

/** Defaults, plus the heartbeat that the docs recommend for quick tasks. */
export const config = {
  localConcurrency: 4,
  pollingIntervalSeconds: 0.5,
  heartbeatSeconds: 30,
  expireInSeconds: 900,
  retryDelay: 0,
} as const;

/** pg-boss wants UUIDs for custom job IDs. */
export function uuidFor(id: string): string {
  const h = createHash('sha256').update(id).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
