import { reverse } from 'node:dns/promises';
import { effect, observe } from '@faultline/adapter-kit';
import { createRecorder } from './recorder.ts';

/** Docker answers with the container's full name: `<run>-<service>-1.<network>`. */
async function whoIs(address: string): Promise<string> {
  const [name = ''] = await reverse(address.replace(/^::ffff:/, '')).catch(() => []);
  return /-(worker-\d+)-1\./.exec(name)?.[1] ?? 'a worker';
}

const delayMs = Number(process.env.FAULTLINE_RECORDER_DELAY_MS ?? 100);
createRecorder({ effect, observe }, { delayMs, whoIs }).listen(8090, () => console.log('recorder ready'));
process.on('SIGTERM', () => process.exit(0));
