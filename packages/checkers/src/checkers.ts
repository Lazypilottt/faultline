import type { Checker } from './check.ts';
import { concurrency, dedup, duplicates, earlyStart, lostWork, retryBound } from './job-checkers.ts';
import { chargedOnce, llmCallsOnce } from './agent-checkers.ts';
import type { Property } from './properties.ts';
import { activityRuns, stepNotRerun, workflowCompletes, workflowDedup } from './workflow-checkers.ts';

export const checkers: Record<Property, Checker> = {
  no_lost_work: lostWork,
  at_most_n_runs: duplicates,
  concurrency_limit: concurrency,
  retry_bound: retryBound,
  no_early_start: earlyStart,
  dedup_key_suppresses: dedup,
  workflow_completes: workflowCompletes,
  step_not_rerun: stepNotRerun,
  activity_runs: activityRuns,
  workflow_dedup: workflowDedup,
  llm_calls_once: llmCallsOnce,
  charged_once: chargedOnce,
};
