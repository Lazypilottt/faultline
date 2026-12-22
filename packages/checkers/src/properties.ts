/** Everything a claim can be about. Each one has exactly one checker. */
export const properties = {
  no_lost_work: 'Every acknowledged job runs to completion or ends in a failed state the system reports.',
  at_most_n_runs: 'A job completes at most n times.',
  concurrency_limit: 'No more jobs run at once than the configured limit.',
  retry_bound: 'A failing job is not attempted more often than configured.',
  no_early_start: 'A delayed job does not start before its scheduled time.',
  dedup_key_suppresses: 'Of several jobs with one deduplication key, only one runs.',
} as const;

export type Property = keyof typeof properties;
export const propertyNames = Object.keys(properties) as [Property, ...Property[]];
