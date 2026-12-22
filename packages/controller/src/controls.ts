import type { Property } from '@faultline/checkers';
import { listAdapters } from './adapters.ts';
import { checkRun, loadRun } from './check.ts';
import { run } from './run.ts';
import { errorText } from './util.ts';

export interface ControlResult {
  system: string;
  property: Property;
  runs: number;
  caught: number;
  /** Anomalies found per run, median. */
  median: number;
  problems: string[];
}

/** Run tasks with at most `width` going at once. Results keep their order. */
export async function pool<T, R>(
  items: readonly T[],
  width: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await work(items[i]!);
      }
    }),
  );
  return results;
}

/** If the checkers miss a planted bug, no other result of theirs can be trusted. */
export async function runControls(o: {
  seeds: number;
  parallel: number;
  duration: number;
  signal: AbortSignal;
  say: (message: string) => void;
}): Promise<ControlResult[]> {
  const controls = listAdapters().filter((a) => a.control !== undefined);
  const tasks = controls.flatMap((a) => Array.from({ length: o.seeds }, (_, i) => ({ a, seed: i + 1 })));
  const outcomes = await pool(tasks, o.parallel, async ({ a, seed }) => {
    const { caughtBy, faults } = a.control!;
    try {
      const result = await run(
        {
          system: a.system,
          faults,
          seed,
          durationMs: o.duration,
          ratePerSec: 20,
          jobDurationMs: 500,
          intensity: 12,
          drainTimeoutMs: 60_000,
        },
        o.signal,
      );
      const report = checkRun(loadRun(result.dir));
      const found = report.findings.find((f) => f.kind === 'violation' && f.property === caughtBy);
      o.say(`${a.system} seed ${seed}: ${found ? `caught, ${found.count} anomalies` : 'MISSED'}`);
      return { system: a.system, count: found?.count ?? 0, problems: result.meta.problems };
    } catch (error) {
      o.signal.throwIfAborted();
      return { system: a.system, count: 0, problems: [`seed ${seed}: ${errorText(error)}`] };
    }
  });
  return controls.map((a) => {
    const own = outcomes.filter((x) => x.system === a.system);
    const counts = own.map((x) => x.count).sort((x, y) => x - y);
    return {
      system: a.system,
      property: a.control!.caughtBy,
      runs: own.length,
      caught: counts.filter((c) => c > 0).length,
      median: counts[Math.floor(counts.length / 2)] ?? 0,
      problems: own.flatMap((x) => x.problems),
    };
  });
}
