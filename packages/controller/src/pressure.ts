import { readFileSync } from 'node:fs';

const resources = ['cpu', 'io', 'memory'] as const;
type Resource = (typeof resources)[number];
export type Pressure = Record<Resource, number>;

/** Total time, in µs, that at least one process has waited for a resource. From /proc/pressure. */
export function stalledUs(text: string): number {
  const match = /^some .*total=(\d+)$/m.exec(text);
  if (!match) throw new Error('not a pressure file');
  return Number(match[1]);
}

/** Start measuring. The returned function gives the share of time since then, in percent. */
export function watchPressure(): () => Pressure | undefined {
  const read = () => {
    const at = performance.now();
    const stalled = resources.map((r) => stalledUs(readFileSync(`/proc/pressure/${r}`, 'utf8')));
    return { at, stalled };
  };
  try {
    const before = read();
    return () => {
      const after = read();
      const share = (i: number) =>
        Math.round((after.stalled[i]! - before.stalled[i]!) / 10 / (after.at - before.at));
      return { cpu: share(0), io: share(1), memory: share(2) };
    };
  } catch {
    // Not Linux, or a kernel without pressure accounting.
    return () => undefined;
  }
}

/** Above these, timings say more about the host than about the system under test. */
const limits: Pressure = { cpu: 60, io: 40, memory: 10 };

export const overloadWarnings = (p: Pressure | undefined) =>
  p === undefined
    ? []
    : resources
        .filter((r) => p[r] > limits[r])
        .map((r) => `the host was short of ${r} for ${p[r]}% of the run, so do not trust the timings`);
