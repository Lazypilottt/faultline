import { serveControl } from '@faultline/adapter-kit';

// The control node plays the application that hands work to the system. It is
// never faulted itself, but it does lose its connections when the system goes down.
serveControl({
  describe: () => ({
    system: 'example',
    version: '0.0.0', // Use installedVersion('<package>').
    workloads: ['jobs'],
    options: [], // List only what the system supports natively.
    config: {}, // Everything that differs from the defaults, for the report.
  }),
  setup: () => Promise.reject(new Error('create queues and schemas here')),
  // Resolve only once the system has acknowledged the job. Throw `Rejected` if the
  // system definitely refused it. Any other error is recorded as "outcome unknown".
  enqueue: (job) => Promise.reject(new Error(`send ${job.id} here`)),
  // Ask the system, not the witness: this is the system's own view of each job.
  finalStates: () => Promise.reject(new Error('look up the state of every job here')),
  teardown: () => Promise.resolve(),
});
