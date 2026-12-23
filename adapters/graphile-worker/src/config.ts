export const connectionString = process.env.DATABASE_URL!;
export const task = 'job';

/** `failJobBatchDelay` and `completeJobBatchDelay` stay off, as by default: they delay acknowledgements. */
export const config = { concurrentJobs: 4, pollInterval: 1000 } as const;
