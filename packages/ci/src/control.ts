import { Rejected, serveControl, sleep } from '@faultline/adapter-kit';
import { finalState } from '@faultline/protocol';
import { z } from 'zod';

/**
 * Drives a team's own code through the producer service that they write:
 *
 *   POST /start  {"id": "job-1"}     starts one piece of work under that ID
 *   POST /status {"ids": ["job-1"]}  answers {"job-1": "completed"}
 */
const producer = process.env.FAULTLINE_PRODUCER_URL!;

async function ask(path: string, body: unknown): Promise<unknown> {
  const response = await fetch(`${producer}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  if (response.ok) return text === '' ? {} : JSON.parse(text);
  const message = `the producer answered ${response.status} to ${path}: ${text.slice(0, 300)}`;
  throw response.status >= 400 && response.status < 500 ? new Rejected(message) : new Error(message);
}

const started = z.looseObject({ deduplicated: z.boolean().optional() });
const statuses = z.record(z.string(), finalState);

serveControl({
  describe: () => ({ system: 'ci', version: '0.0.0', workloads: ['jobs'], options: [], config: {} }),
  async setup() {
    for (let i = 0; ; i++) {
      try {
        // An ID that was never started, so the producer has to look it up in its queue or engine.
        const { probe } = statuses.parse(await ask('/status', { ids: ['probe'] }));
        if (probe !== 'missing')
          throw new Error(`expected {"probe": "missing"} from /status, not "${probe}"`);
        return;
      } catch (error) {
        // A refused request will not get better by waiting.
        if (error instanceof Rejected || i === 60) throw error;
        await sleep(500);
      }
    }
  },
  async enqueue(job) {
    const { deduplicated } = started.parse(await ask('/start', { id: job.id }));
    return deduplicated === undefined ? {} : { deduplicated };
  },
  async finalStates(items) {
    return new Map(Object.entries(statuses.parse(await ask('/status', { ids: items.map((i) => i.id) }))));
  },
  teardown: () => Promise.resolve(),
});
