import { Inngest } from 'inngest';

export const eventName = 'faultline/workflow.requested';
/** Triggers a function that does nothing, to find out whether the workers are registered. */
export const probeName = 'faultline/probe';
export const inngest = new Inngest({ id: 'faultline', appVersion: '1' });

export const config = { retries: 4, maxWorkerConcurrency: 10 } as const;
