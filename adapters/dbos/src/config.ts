export const systemDatabaseUrl = process.env.DATABASE_URL!;
export const queueName = 'faultline';
export const workflowName = 'steps';

export const config = {
  /** Every worker keeps its ID over restarts, so that it recovers its own workflows. */
  executorId: 'stable, one per worker',
  conductor: 'not used',
  applicationVersion: '1',
} as const;
