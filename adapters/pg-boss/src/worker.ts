import { guardWorker, runJob, sleep } from '@faultline/adapter-kit';
import type { JobSpec } from '@faultline/protocol';
import { Client } from 'pg';
import { PgBoss } from 'pg-boss';
import { config, databaseUrl, dedupQueue, queue } from './config.ts';

guardWorker();

/** Wait until the control node has created the queues, and read the run's concurrency limit. */
async function settings(): Promise<number | undefined> {
  for (;;) {
    const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 3000 });
    client.on('error', () => undefined);
    try {
      await client.connect();
      const { rows } = await client.query<{ concurrency_limit: number | null }>(
        'select concurrency_limit from faultline_settings',
      );
      if (rows[0]) return rows[0].concurrency_limit ?? undefined;
    } catch {
      // Not set up yet, or the database is down right now.
    } finally {
      await client.end().catch(() => undefined);
    }
    await sleep(500);
  }
}

async function startBoss(): Promise<PgBoss> {
  for (;;) {
    const boss = new PgBoss(databaseUrl);
    boss.on('error', (error) => console.error('pg-boss:', error.message));
    try {
      return await boss.start();
    } catch (error) {
      console.error('could not start pg-boss, trying again:', error);
      await boss.stop({ graceful: false }).catch(() => undefined);
      await sleep(1000);
    }
  }
}

const limit = await settings();
const boss = await startBoss();
for (const name of [queue, dedupQueue]) {
  await boss.work<JobSpec>(
    name,
    {
      includeMetadata: true,
      localConcurrency: config.localConcurrency,
      pollingIntervalSeconds: config.pollingIntervalSeconds,
      ...(limit && { groupConcurrency: limit }),
    },
    async ([job]) => runJob(job!.data, job!.retryCount + 1),
  );
}
