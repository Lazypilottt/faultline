import type { FaultEvent } from '@faultline/protocol';

export type Schedule = readonly FaultEvent[];

export interface ShrinkOptions {
  /** Does this schedule still trigger the same finding? Usually a whole run, so it is slow. */
  stillFails: (schedule: Schedule) => Promise<boolean>;
  /** How many candidates to try at once. */
  parallel?: number;
  /** Do not shorten a fault below this. */
  minDurationMs?: number;
  say?: (message: string) => void;
}

export interface ShrinkResult {
  schedule: FaultEvent[];
  /** Schedules that were tried, including the original. */
  tried: number;
}

const describe = (s: Schedule) =>
  s.length === 0
    ? 'no faults'
    : `${s.length} fault${s.length === 1 ? '' : 's'}: ` +
      s.map((e) => `${e.type} ${e.targets.join('+')} ${e.durationMs} ms`).join(', ');

/**
 * Find a small fault schedule that still triggers a finding. First whole faults
 * are removed by delta debugging: halves, then quarters, down to single faults.
 * Then the ones left get fewer targets and shorter durations.
 *
 * Returns undefined if the original schedule does not trigger the finding again.
 */
export async function shrinkSchedule(
  original: Schedule,
  options: ShrinkOptions,
): Promise<ShrinkResult | undefined> {
  const { parallel = 1, minDurationMs = 500, say = () => undefined } = options;
  const known = new Map<string, Promise<boolean>>();
  const fails = (s: Schedule) => {
    const key = JSON.stringify(s);
    let result = known.get(key);
    if (!result) known.set(key, (result = options.stillFails(s)));
    return result;
  };
  /** The first candidate that still fails. Tries a few at a time and stops at the first hit. */
  const firstFailing = async (candidates: readonly FaultEvent[][]): Promise<FaultEvent[] | undefined> => {
    for (let i = 0; i < candidates.length; i += parallel) {
      const batch = candidates.slice(i, i + parallel);
      const results = await Promise.all(batch.map(fails));
      const hit = batch[results.indexOf(true)];
      if (hit) {
        say(`still fails with ${describe(hit)}`);
        return hit;
      }
    }
    return undefined;
  };

  // The empty schedule goes along with the original: some bugs need no fault at all.
  const [reproduced, withoutFaults] = await Promise.all([fails(original), fails([])]);
  if (withoutFaults) return { schedule: [], tried: known.size };
  if (!reproduced) return undefined;

  let current = [...original];
  let chunks = 2;
  while (current.length > 1) {
    const size = Math.ceil(current.length / chunks);
    const parts: FaultEvent[][] = [];
    for (let i = 0; i < current.length; i += size) parts.push(current.slice(i, i + size));
    const rests = parts.map((part) => current.filter((e) => !part.includes(e)));
    // With two parts, each part is the other one's rest.
    const smaller = await firstFailing(parts.length > 2 ? [...parts, ...rests] : parts);
    if (smaller) {
      chunks = parts.includes(smaller) ? 2 : Math.max(2, parts.length - 1);
      current = smaller;
    } else if (size === 1) {
      break;
    } else {
      chunks = Math.min(current.length, chunks * 2);
    }
  }

  const replace = (i: number, change: Partial<FaultEvent>) =>
    current.map((e, j) => (j === i ? { ...e, ...change } : e));
  for (let i = 0; i < current.length; i++) {
    for (;;) {
      const { targets } = current[i]!;
      if (targets.length === 1) break;
      const fewer = await firstFailing(
        targets.map((t) => replace(i, { targets: targets.filter((x) => x !== t) })),
      );
      if (!fewer) break;
      current = fewer;
    }
    for (;;) {
      const { durationMs } = current[i]!;
      const lengths = [Math.floor(durationMs / 4), Math.floor(durationMs / 2)];
      const shorter = await firstFailing(
        lengths.filter((ms) => ms >= minDurationMs).map((ms) => replace(i, { durationMs: ms })),
      );
      if (!shorter) break;
      current = shorter;
    }
  }
  return { schedule: current, tried: known.size };
}
