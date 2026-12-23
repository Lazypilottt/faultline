/** Everything a claim can be about. Each one has exactly one checker. */
export const properties = {
  no_lost_work: 'Every acknowledged job runs to completion or ends in a failed state the system reports.',
  at_most_n_runs: 'A job completes at most n times.',
  concurrency_limit: 'No more jobs run at once than the configured limit.',
  retry_bound: 'A failing job is not attempted more often than configured.',
  no_early_start: 'A delayed job does not start before its scheduled time.',
  dedup_key_suppresses: 'Of several jobs with one deduplication key, only one runs.',
  workflow_completes: 'Every acknowledged workflow runs all of its steps and ends.',
  step_not_rerun: 'A step does not run again once the workflow has moved past it.',
  activity_runs: 'A step completes at most n times.',
  workflow_dedup: 'Starting a workflow twice with one ID creates one execution.',
  llm_calls_once: 'An agent run pays for each of its LLM calls once.',
  charged_once: 'An agent run charges its customer once.',
} as const;

export type Property = keyof typeof properties;
export const propertyNames = Object.keys(properties) as [Property, ...Property[]];
