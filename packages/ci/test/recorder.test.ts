import type { AddressInfo } from 'node:net';
import type { EffectInput } from '@faultline/adapter-kit';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createRecorder } from '../src/recorder.ts';

let effects: EffectInput[];
let replays: number;
let server: ReturnType<typeof createRecorder>;
let url: string;

beforeEach(async () => {
  effects = [];
  replays = 0;
  server = createRecorder(
    {
      effect: (input, body) => {
        effects.push(input);
        return body();
      },
      observe: () => {
        replays++;
        return Promise.resolve();
      },
    },
    { delayMs: 20, whoIs: () => Promise.resolve('worker-2') },
  );
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
});

const send = (path: string, key?: string) =>
  fetch(url + path, { method: 'POST', body: '{}', ...(key && { headers: { 'idempotency-key': key } }) });

test('every request is one effect of its ID', async () => {
  await send('/email/job-1');
  await send('/email/job-1');
  await fetch(`${url}/invoice/job%2F1`);
  expect(effects).toMatchObject([
    { id: 'job-1/email', attempt: 1, worker: 'worker-2', kind: 'request' },
    { id: 'job-1/email', attempt: 2 },
    { id: 'job/1/invoice', attempt: 1 },
  ]);
});

test('a repeated idempotency key has no effect, also while the first request is still running', async () => {
  const answers = await Promise.all([send('/email/job-1', 'k'), send('/email/job-1', 'k')]);
  answers.push(await send('/email/job-1', 'k'), await send('/invoice/job-1', 'k'));
  expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200]);
  expect(effects.map((e) => e.id)).toEqual(['job-1/email', 'job-1/invoice']);
  expect(replays).toBe(2);
});

test('a path that names no effect and ID is refused', async () => {
  expect((await send('/email')).status).toBe(404);
  expect((await send('/email/job-1/more')).status).toBe(404);
  expect(effects).toEqual([]);
});
