import { appendFileSync, chmodSync, closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import type { HistoryEvent } from '@faultline/protocol';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Adapters are meant to be started by faultline.`);
  return value;
}

export const node = () => required('FAULTLINE_NODE');
export const witnessUrl = () => required('FAULTLINE_WITNESS_URL');

export const monoUs = () => Number(process.hrtime.bigint() / 1000n);

export { sleep };

let fd: number | undefined;

/**
 * Append one event to this node's history file.
 *
 * The write is synchronous and goes to a bind mount, so an event that has been
 * recorded survives a SIGKILL a microsecond later, and recording keeps working
 * while the node is partitioned. An HTTP call to the controller would do neither.
 */
export function record(event: Omit<HistoryEvent, 'node' | 'wall' | 'mono'>): void {
  if (fd === undefined) {
    const path = `${required('FAULTLINE_EVENTS_DIR')}/${node()}.jsonl`;
    // A process killed mid-write leaves a torn last line. Start on a fresh one.
    appendFileSync(path, '');
    const previous = readFileSync(path);
    fd = openSync(path, 'a');
    chmodSync(path, 0o666);
    if (previous.length > 0 && previous.at(-1) !== 10) writeSync(fd, '\n');
  }
  writeSync(fd, `${JSON.stringify({ ...event, node: node(), wall: Date.now(), mono: monoUs() })}\n`);
}

export function closeHistory(): void {
  if (fd !== undefined) closeSync(fd);
  fd = undefined;
}

export function errorText(error: unknown): string {
  if (error instanceof AggregateError) return error.errors.map(errorText).join('; ') || error.message;
  return error instanceof Error ? error.message : String(error);
}

/** The installed version of a dependency, read from disk rather than trusted from config. */
export function installedVersion(packageName: string): string {
  const path = `/app/node_modules/${packageName}/package.json`;
  return (JSON.parse(readFileSync(path, 'utf8')) as { version: string }).version;
}
