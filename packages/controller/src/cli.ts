import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Command, InvalidArgumentError } from 'commander';
import type { Report } from '@faultline/checkers';
import { jobOptions, type JobOption, type WorkloadKind } from '@faultline/protocol';
import { findAdapter, listAdapters } from './adapters.ts';
import { checkRun, describeReport, loadRun, readGuarantees } from './check.ts';
import { conformanceProblems } from './conformance.ts';
import { runControls } from './controls.ts';
import { connect, sweep } from './docker.ts';
import { checkQuotes, fetchText } from './quotes.ts';
import { run, type RunOptions } from './run.ts';
import { errorText, parseDuration, repoRoot } from './util.ts';

const program = new Command('faultline').description(
  'A correctness lab for job queues and durable-execution engines.',
);

const duration = (text: string) => {
  try {
    return parseDuration(text);
  } catch (error) {
    throw new InvalidArgumentError(errorText(error));
  }
};
const number = (text: string) => {
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) throw new InvalidArgumentError('Expected a positive number.');
  return value;
};
const list = (text: string) => (text === 'none' ? [] : text.split(',').map((s) => s.trim()));
const jobOptionList = (text: string) =>
  list(text).map((name) => {
    const option = jobOptions.find((o) => o === name);
    if (!option) throw new InvalidArgumentError(`Known options: ${jobOptions.join(', ')}.`);
    return option;
  });

const hasViolation = (report: Report) => report.findings.some((f) => f.kind === 'violation');

/** Turn Ctrl-C, SIGTERM and stray errors into an orderly abort, so clusters are always removed. */
function abortable(): AbortSignal {
  const controller = new AbortController();
  const stop = (why: string) => {
    if (!controller.signal.aborted) console.error(`\n${why}: cleaning up, please wait`);
    process.exitCode = 130;
    controller.abort(new Error(why));
  };
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(name, () => stop(name));
  process.on('uncaughtException', (error) => stop(`unexpected error: ${error.stack ?? error.message}`));
  return controller.signal;
}

interface RunFlags {
  system: string;
  workload?: WorkloadKind;
  faults: string;
  seed: number;
  duration: number;
  rate: number;
  intensity: number;
  options?: JobOption[];
  jobDuration?: number;
  concurrencyLimit?: number;
  steps?: number;
  topology?: string[];
  drainTimeout: number;
}

const toRunOptions = (f: RunFlags): RunOptions => ({
  system: f.system,
  faults: f.faults,
  seed: f.seed,
  durationMs: f.duration,
  ratePerSec: f.rate,
  intensity: f.intensity,
  drainTimeoutMs: f.drainTimeout,
  ...(f.workload && { workload: f.workload }),
  ...(f.options && { options: f.options }),
  ...(f.jobDuration !== undefined && { jobDurationMs: f.jobDuration }),
  ...(f.concurrencyLimit !== undefined && { concurrencyLimit: f.concurrencyLimit }),
  ...(f.steps !== undefined && { steps: f.steps }),
  ...(f.topology && { topologies: f.topology }),
});

program
  .command('run')
  .description('start a cluster, run a workload under faults, and check the history')
  .requiredOption('--system <name>', 'the system to test')
  .option('--workload <kind>', 'jobs or workflows (default: the first the adapter supports)')
  .option('--faults <mix>', 'for example kill,pause:server,partition@10s-30s', 'none')
  .option('--seed <n>', 'seed for the workload and the fault schedule', number, 1)
  .option('--duration <time>', 'how long to run the workload', duration, 60_000)
  .option('--rate <n>', 'jobs or workflows per second', number, 10)
  .option('--intensity <n>', 'faults per minute', number, 6)
  .option('--options <list>', `job options to mix in: ${jobOptions.join(', ')}, or none`, jobOptionList)
  .option('--job-duration <time>', 'average length of a job or step', duration)
  .option('--concurrency-limit <n>', 'use with --options concurrencyLimit', number)
  .option('--steps <n>', 'steps per workflow', number)
  .option('--topology <list>', "overlays from the adapter's manifest", list)
  .option('--drain-timeout <time>', 'how long to wait for work to finish', duration, 120_000)
  .action(async (flags: RunFlags) => {
    const result = await run(toRunOptions(flags), abortable(), console.error);
    const report = checkRun(loadRun(result.dir));
    console.log(`${result.dir}\n${describeReport(report)}`);
    if (hasViolation(report)) process.exitCode = 1;
  });

program
  .command('check')
  .description('re-run the checkers on a saved run')
  .argument('<run>', 'run ID or folder')
  .action((idOrDir: string) => {
    const report = checkRun(loadRun(idOrDir));
    console.log(describeReport(report));
    if (hasViolation(report)) process.exitCode = 1;
  });

program
  .command('controls')
  .description('run the deliberately broken queues and make sure the checkers catch each one')
  .option('--seeds <n>', 'how many seeds to try, starting at 1', number, 10)
  .option('--parallel <n>', 'clusters to run at once', number, 4)
  .option('--duration <time>', 'length of each run', duration, 30_000)
  .action(async (flags: { seeds: number; parallel: number; duration: number }) => {
    const results = await runControls({ ...flags, signal: abortable(), say: console.error });
    for (const r of results) {
      console.log(
        `${r.system.padEnd(16)} ${r.property}: caught on ${r.caught} of ${r.runs} runs, ` +
          `${r.median} anomalies per run (median)`,
      );
      for (const p of r.problems) console.log(`  ${p}`);
      if (r.caught < r.runs || r.problems.length > 0) process.exitCode = 1;
    }
  });

program
  .command('conformance')
  .description('check that an adapter reports truthfully, on short runs without faults')
  .requiredOption('--system <name>', 'the adapter to check')
  .option('--duration <time>', 'length of each run', duration, 15_000)
  .action(async (flags: { system: string; duration: number }) => {
    const signal = abortable();
    const check = async (workload: WorkloadKind) => {
      const result = await run(
        {
          system: flags.system,
          workload,
          faults: 'none',
          seed: 1,
          durationMs: flags.duration,
          ratePerSec: workload === 'jobs' ? 10 : 2,
          intensity: 0,
          drainTimeoutMs: 60_000,
        },
        signal,
        (message) => console.error(`[${workload}] ${message}`),
      );
      const problems = conformanceProblems(result);
      console.log(`${flags.system} ${workload}: ${problems.length === 0 ? 'conforms' : 'does NOT conform'}`);
      for (const p of problems) console.log(`  ${p}`);
      if (problems.length > 0) process.exitCode = 1;
    };
    const outcomes = await Promise.allSettled(findAdapter(flags.system).workloads.map(check));
    for (const o of outcomes) if (o.status === 'rejected') throw o.reason;
  });

program
  .command('quotes')
  .description('check that every quoted guarantee is in the documentation at the recorded commit')
  .action(async () => {
    const dir = join(repoRoot, 'guarantees');
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.yaml'))) {
      const own = (url: string) => !url.startsWith('http');
      const checks = await checkQuotes(readGuarantees(join(dir, file)), fetchText);
      const bad = checks.filter((c) => c.problem && !own(c.url));
      console.log(`${file}: ${checks.length - bad.length} of ${checks.length} quotes confirmed`);
      for (const c of bad) console.log(`  "${c.quote.slice(0, 70)}..." ${c.problem}`);
      if (bad.length > 0) process.exitCode = 1;
    }
  });

program
  .command('systems')
  .description('list the adapters')
  .action(() => {
    for (const a of listAdapters()) {
      console.log(
        `${a.system.padEnd(18)} ${a.title} (${a.workloads.join(', ')})${a.control ? ' [control]' : ''}`,
      );
    }
  });

program
  .command('cleanup')
  .description('remove leftover containers, networks and volumes, for example after a crash of the machine')
  .option('--run <id>', 'only this run (default: all runs, including any still going)')
  .action(async (flags: { run?: string }) => {
    const removed = await sweep(await connect(), flags.run);
    console.log(removed.length === 0 ? 'nothing to remove' : `removed:\n  ${removed.join('\n  ')}`);
  });

const planned: [string, string][] = [
  ['shrink', 'reduce a failing fault schedule to a minimal one'],
  ['repro', 'rerun a saved run and report how often its finding recurs'],
  ['report', 'build the report for one system'],
  ['ci', "run a team's own workers under faults and fail on broken expectations"],
];
for (const [name, description] of planned) {
  program
    .command(name)
    .description(description)
    .action(() => {
      console.error(`"${name}" is planned but not built yet.`);
      process.exitCode = 2;
    });
}

try {
  await program.parseAsync();
} catch (error) {
  console.error(`error: ${errorText(error)}`);
  process.exitCode ||= 1;
}
