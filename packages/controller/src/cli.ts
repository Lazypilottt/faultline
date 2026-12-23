import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Command, InvalidArgumentError, Option } from 'commander';
import type { Report } from '@faultline/checkers';
import {
  agentStyles,
  jobOptions,
  workloadKinds,
  type AgentStyle,
  type JobOption,
  type WorkloadKind,
} from '@faultline/protocol';
import { findAdapter, listAdapters } from './adapters.ts';
import { checkRun, describeReport, loadRun, readGuarantees } from './check.ts';
import { addToJobSummary, ci, ciSummary, readCiConfig } from './ci.ts';
import { conformanceProblems } from './conformance.ts';
import { pool, runControls } from './controls.ts';
import { connect, sweep } from './docker.ts';
import { publish } from './publish.ts';
import { checkQuotes, fetchText } from './quotes.ts';
import {
  defaultReproducerPath,
  loadReproducer,
  pickFinding,
  reproduce,
  shrinkRun,
  type Reproducer,
} from './repro.ts';
import { writeReport } from './report.ts';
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
  rate?: number;
  intensity: number;
  options?: JobOption[];
  jobDuration?: number;
  concurrencyLimit?: number;
  steps?: number;
  style?: AgentStyle;
  topology?: string[];
  drainTimeout: number;
}

const toRunOptions = (f: RunFlags): RunOptions => ({
  system: f.system,
  faults: f.faults,
  seed: f.seed,
  durationMs: f.duration,
  intensity: f.intensity,
  drainTimeoutMs: f.drainTimeout,
  ...(f.workload && { workload: f.workload }),
  ...(f.rate !== undefined && { ratePerSec: f.rate }),
  ...(f.options && { options: f.options }),
  ...(f.jobDuration !== undefined && { jobDurationMs: f.jobDuration }),
  ...(f.concurrencyLimit !== undefined && { concurrencyLimit: f.concurrencyLimit }),
  ...(f.steps !== undefined && { steps: f.steps }),
  ...(f.style && { style: f.style }),
  ...(f.topology && { topologies: f.topology }),
});

program
  .command('run')
  .description('start a cluster, run a workload under faults, and check the history')
  .requiredOption('--system <name>', 'the system to test')
  .addOption(
    new Option('--workload <kind>', 'what to run (default: the first the adapter supports)').choices(
      workloadKinds,
    ),
  )
  .option('--faults <mix>', 'for example kill,pause:server,partition@10s-30s', 'none')
  .option('--seed <n>', 'seed for the workload and the fault schedule', number, 1)
  .option('--duration <time>', 'how long to run the workload', duration, 60_000)
  .option('--rate <n>', 'how many to start per second (default: 10 jobs or 2 workflows)', number)
  .option('--intensity <n>', 'faults per minute', number, 6)
  .option('--options <list>', `job options to mix in: ${jobOptions.join(', ')}, or none`, jobOptionList)
  .option('--job-duration <time>', 'average length of a job or step', duration)
  .option('--concurrency-limit <n>', 'use with --options concurrencyLimit', number)
  .option('--steps <n>', 'steps per workflow', number)
  .addOption(
    new Option('--style <style>', 'how agent runs handle side effects (default: recommended)').choices(
      agentStyles,
    ),
  )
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

/** `count` runs out of `times`. A finding that never comes back is a failure. */
async function printRate(r: Reproducer, times: number, parallel: number, signal: AbortSignal) {
  const attempts = await reproduce(r, { times, parallel, signal, say: console.error });
  const seen = attempts.filter((a) => a.seen).length;
  console.log(`${r.finding} was seen in ${seen} of ${times} runs`);
  for (const p of attempts.flatMap((a) => a.problems)) console.log(`  harness problem: ${p}`);
  if (seen === 0) process.exitCode = 1;
}

program
  .command('repro')
  .description('repeat a run with the same workload and faults, and report how often a finding comes back')
  .argument('<run>', 'run ID, run folder, or a reproducer file written by `shrink`')
  .option('--finding <property/category>', 'which finding to look for (default: the worst one)')
  .option('--times <n>', 'how many runs', number, 10)
  .option('--parallel <n>', 'clusters to run at once', number, 3)
  .action(async (target: string, flags: { finding?: string; times: number; parallel: number }) => {
    await printRate(loadReproducer(target, flags.finding), flags.times, flags.parallel, abortable());
  });

program
  .command('shrink')
  .description('reduce the fault schedule of a run to the few faults that a finding needs')
  .argument('<run>', 'run ID or folder')
  .option('--finding <property/category>', 'which finding to keep (default: the worst one)')
  .option(
    '--tries <n>',
    'runs to give each candidate, for findings that do not come back every time',
    number,
    1,
  )
  .option('--parallel <n>', 'clusters to run at once', number, 3)
  .option('--out <file>', 'where to write the reproducer (default: reproducer.json in the run folder)')
  .action(
    async (target: string, flags: { finding?: string; tries: number; parallel: number; out?: string }) => {
      const saved = loadRun(target);
      const finding = pickFinding(checkRun(saved), flags.finding);
      const out = resolve(flags.out ?? defaultReproducerPath(saved));
      const result = await shrinkRun(saved, finding, {
        ...flags,
        out,
        signal: abortable(),
        say: console.error,
      });
      if (!result) {
        console.log('the finding did not come back with the original faults, so there is nothing to shrink');
        process.exitCode = 1;
        return;
      }
      const { faults, runsNeeded } = result.shrunkFrom!;
      console.log(
        `${result.finding}: ${faults} faults reduced to ${result.schedule.length}, in ${runsNeeded} runs`,
      );
      for (const e of result.schedule) {
        console.log(`  at ${e.at} ms: ${e.type} ${e.targets.join(', ')} for ${e.durationMs} ms`);
      }
      console.log(`${out}\n${result.command}`);
    },
  );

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
    const check = async (workload: WorkloadKind, style?: AgentStyle) => {
      const name = style ? `${workload}, ${style}` : workload;
      const result = await run(
        {
          system: flags.system,
          workload,
          faults: 'none',
          seed: 1,
          durationMs: flags.duration,
          intensity: 0,
          drainTimeoutMs: 60_000,
          // Enough for every worker to find something to do, also where workers poll.
          ...(workload !== 'jobs' && { ratePerSec: 6 }),
          ...(style && { style }),
        },
        signal,
        (message) => console.error(`[${name}] ${message}`),
      );
      const problems = conformanceProblems(result);
      console.log(`${flags.system} ${name}: ${problems.length === 0 ? 'conforms' : 'does NOT conform'}`);
      for (const p of problems) console.log(`  ${p}`);
      if (problems.length > 0) process.exitCode = 1;
    };
    const checks = findAdapter(flags.system).workloads.flatMap((w) =>
      w === 'agents' ? agentStyles.map((style) => () => check(w, style)) : [() => check(w)],
    );
    // Not all at once: on an overloaded machine, a healthy system looks broken.
    const outcomes = await pool(checks, 2, (start) =>
      start().then(
        () => undefined,
        (error: unknown) => errorText(error),
      ),
    );
    const failed = outcomes.filter((o) => o !== undefined);
    if (failed.length > 0) throw new Error(failed.join('; '));
  });

program
  .command('report')
  .description('build the draft report for one system from its saved runs')
  .requiredOption('--system <name>', 'the system to report on')
  .action((flags: { system: string }) => {
    const { path, runs, confidential, untriaged } = writeReport(flags.system);
    console.log(`${path} (${runs} runs)`);
    for (const c of confidential) console.log(`kept out of the draft: ${c.finding}, see ${c.path}`);
    for (const key of untriaged) console.log(`not triaged yet: ${key}`);
  });

program
  .command('publish')
  .description(
    "write a system's report and selected histories for the public site, once its draft is approved",
  )
  .requiredOption('--system <name>', 'the system to publish')
  .option('--out <dir>', 'where to write', join(repoRoot, 'reports'))
  .action((flags: { system: string; out: string }) => {
    const { dir, summary } = publish(flags.system, resolve(flags.out));
    const hidden = summary.results.filter((r) => r.state === 'disclosure').length;
    console.log(`${dir}: ${summary.runs} runs, ${summary.histories.length} histories`);
    if (hidden > 0) console.log(`${hidden} properties are shown as under disclosure`);
    console.log('Nothing is public until you commit and push it.');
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

program
  .command('ci')
  .description("run a team's own workers under faults and fail if their expectations are broken")
  .option('--config <file>', 'what to run and what to expect', 'faultline.ci.yaml')
  .option('--seed <n>', 'use this seed and not the one in the file', number)
  .action(async (flags: { config: string; seed?: number }) => {
    const config = readCiConfig(resolve(flags.config));
    const outcome = await ci({ ...config, seed: flags.seed ?? config.seed }, abortable(), console.error);
    const summary = ciSummary(outcome);
    console.log(summary);
    addToJobSummary(summary);
    if (!outcome.ok) process.exitCode = 1;
  });

try {
  await program.parseAsync();
} catch (error) {
  console.error(`error: ${errorText(error)}`);
  process.exitCode ||= 1;
}
