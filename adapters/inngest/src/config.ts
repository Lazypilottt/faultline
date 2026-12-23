import { Inngest } from 'inngest';

export const eventName = 'faultline/workflow.requested';
export const inngest = new Inngest({ id: 'faultline', appVersion: '1' });

export const config = { retries: 4, maxWorkerConcurrency: 10 } as const;
