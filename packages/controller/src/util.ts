import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');

const run = promisify(execFile);

/** Run a program without a shell and return its stdout. Failures carry stderr. */
export async function sh(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<string> {
  try {
    const { stdout } = await run(command, args, {
      cwd: options.cwd ?? repoRoot,
      env: options.env ?? process.env,
      timeout: options.timeoutMs ?? 0,
      maxBuffer: 256 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    const { stderr = '', stdout = '' } = error as { stderr?: string; stdout?: string };
    const detail = (stderr || stdout).trim().split('\n').slice(-15).join('\n');
    throw new Error(`${command} ${args.slice(0, 4).join(' ')} failed:\n${detail || String(error)}`, {
      cause: error,
    });
  }
}

const units: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

/** Parse `90s`, `10m`, `1.5h` or `500ms`. */
export function parseDuration(text: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(text.trim());
  if (!match) throw new Error(`"${text}" is not a duration. Use for example 90s, 10m or 1h.`);
  return Math.round(Number(match[1]) * units[match[2]!]!);
}

export function formatDuration(ms: number): string {
  for (const unit of ['h', 'm', 's'] as const) {
    if (ms >= units[unit]! && ms % units[unit]! === 0) return `${ms / units[unit]!}${unit}`;
  }
  return `${ms}ms`;
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  delay(Math.max(0, ms), undefined, signal ? { signal } : {});

export const monoUs = () => Number(process.hrtime.bigint() / 1000n);

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Try until `check` returns something truthy. Errors count as "not yet". */
export async function until<T>(
  what: string,
  timeoutMs: number,
  check: () => Promise<T | undefined | false>,
  signal?: AbortSignal,
  everyMs = 250,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    signal?.throwIfAborted();
    if (performance.now() > deadline) {
      throw new Error(`timed out waiting for ${what}${last ? `: ${errorText(last)}` : ''}`);
    }
    await sleep(everyMs, signal);
  }
}
