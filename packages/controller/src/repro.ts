import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Finding, Report } from '@faultline/checkers';
import { faultEvent, type FaultEvent } from '@faultline/protocol';
import { shrinkSchedule } from '@faultline/shrink';
import { z } from 'zod';
import { checkRun, loadRun, type SavedRun } from './check.ts';
import { pool } from './controls.ts';
import { run, type RunMeta, type RunOptions } from './run.ts';
import { repoRoot } from './util.ts';

/** Everything needed to see a finding again. Written by `shrink` and read by `repro`. */
export interface Reproducer {
  /** `property/category`. */
  finding: string;
  example: string;
  system: string;
  version: string;
  config: Record<string, unknown>;
  images: Record<string, string>;
  /** The commit of Faultline that found it. */
  faultline: string;
  options: Omit<RunOptions, 'schedule'>;
  schedule: FaultEvent[];
  shrunkFrom?: { run: string; faults: number; runsNeeded: number };
  command: string;
}

const savedReproducer = z.looseObject({
  finding: z.string(),
  system: z.string(),
  version: z.string(),
  options: z.looseObject({ system: z.string() }),
  schedule: z.array(faultEvent),
});

export const findingKey = (f: Pick<Finding, 'property' | 'category'>) => `${f.property}/${f.category}`;

/** The finding to chase: the one asked for, or else the worst one. */
export function pickFinding(report: Report, wanted?: string): Finding {
  const known = report.findings.map(findingKey);
  const found = wanted
    ? report.findings.find((f) => findingKey(f) === wanted)
    : (report.findings.find((f) => f.kind === 'violation') ?? report.findings[0]);
  if (found) return found;
  if (wanted) throw new Error(`the run has no finding "${wanted}". It has: ${known.join(', ') || 'none'}`);
  throw new Error('the run has no findings');
}

export function reproducerFor(saved: SavedRun, finding: Finding): Reproducer {
  const { meta } = saved;
  return {
    finding: findingKey(finding),
    example: finding.examples[0]?.summary ?? '',
    system: meta.system,
    version: meta.capabilities.version,
    config: meta.capabilities.config,
    images: Object.fromEntries(
      Object.entries(meta.images).map(([node, i]) => [node, i.digests[0] ?? `${i.image} (${i.id})`]),
    ),
    faultline: meta.faultline.commit + (meta.faultline.dirty ? ' with local changes' : ''),
    options: { ...meta.options, workload: meta.workload.kind, options: [...meta.workload.options] },
    schedule: saved.faults,
    command: `pnpm faultline repro ${relative(repoRoot, saved.dir)} --finding ${findingKey(finding)}`,
  };
}

/** Accepts a run ID, a run folder, or a reproducer file. */
export function loadReproducer(target: string, wanted?: string): Reproducer {
  if (existsSync(target) && statSync(target).isFile()) {
    const parsed = savedReproducer.safeParse(JSON.parse(readFileSync(target, 'utf8')));
    if (!parsed.success) throw new Error(`${target}: ${z.prettifyError(parsed.error)}`);
    return parsed.data as unknown as Reproducer;
  }
  const saved = loadRun(target);
  return reproducerFor(saved, pickFinding(checkRun(saved), wanted));
}

export interface Attempt {
  runId: string;
  seen: boolean;
  count: number;
  problems: RunMeta['problems'];
}

async function attempt(
  r: Pick<Reproducer, 'finding' | 'options'>,
  schedule: readonly FaultEvent[],
  signal: AbortSignal,
): Promise<Attempt> {
  const { dir, meta } = await run({ ...r.options, schedule: [...schedule] }, signal);
  const found = checkRun(loadRun(dir)).findings.find((f) => findingKey(f) === r.finding);
  return {
    runId: meta.runId,
    seen: found !== undefined,
    count: found?.count ?? 0,
    problems: meta.problems,
  };
}

/** Run the same workload and faults several times and see how often the finding comes back. */
export async function reproduce(
  r: Reproducer,
  o: { times: number; parallel: number; signal: AbortSignal; say: (message: string) => void },
): Promise<Attempt[]> {
  return pool(
    Array.from({ length: o.times }, (_, i) => i + 1),
    o.parallel,
    async (n) => {
      const result = await attempt(r, r.schedule, o.signal);
      o.say(`run ${n} (${result.runId}): ${result.seen ? `seen, ${result.count} times` : 'not seen'}`);
      return result;
    },
  );
}

export async function shrinkRun(
  saved: SavedRun,
  finding: Finding,
  o: {
    parallel: number;
    /** Runs to give each candidate before deciding that it does not trigger the finding. */
    tries: number;
    out: string;
    signal: AbortSignal;
    say: (message: string) => void;
  },
): Promise<Reproducer | undefined> {
  const original = reproducerFor(saved, finding);
  const result = await shrinkSchedule(original.schedule, {
    parallel: o.parallel,
    say: o.say,
    stillFails: async (schedule) => {
      for (let i = 0; i < o.tries; i++) {
        const { runId, seen } = await attempt(original, schedule, o.signal);
        o.say(`${runId}, ${schedule.length} faults: ${seen ? 'seen' : 'not seen'}`);
        if (seen) return true;
      }
      return false;
    },
  });
  if (!result) return undefined;
  const reproducer: Reproducer = {
    ...original,
    schedule: result.schedule,
    shrunkFrom: { run: saved.meta.runId, faults: saved.faults.length, runsNeeded: result.tried },
    command: `pnpm faultline repro ${relative(repoRoot, o.out)}`,
  };
  writeFileSync(o.out, `${JSON.stringify(reproducer, null, 2)}\n`);
  return reproducer;
}

export const defaultReproducerPath = (saved: SavedRun) => join(saved.dir, 'reproducer.json');
