import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { join } from 'node:path';
import {
  generateWorkload,
  historyEvent,
  toJsonl,
  type AgentStyle,
  type Capabilities,
  type FaultEvent,
  type HistoryEvent,
  type JobOption,
  type LedgerRow,
  type WorkloadKind,
  type WorkloadParams,
} from '@faultline/protocol';
import { findAdapter, type Adapter } from './adapters.ts';
import { ControlClient } from './client.ts';
import { Cluster, type Node } from './cluster.ts';
import { connect } from './docker.ts';
import { ensureImage } from './images.ts';
import { generateSchedule, Nemesis, parseFaults } from './nemesis/index.ts';
import { watchPressure, type Pressure } from './pressure.ts';
import { errorText, monoUs, repoRoot, sleep, until } from './util.ts';
import { exportLedger } from './witness.ts';

export interface RunOptions {
  system: string;
  workload?: WorkloadKind;
  /** For example `kill,pause:server,partition@10s-30s`. */
  faults: string;
  seed: number;
  durationMs: number;
  /** Defaults to 10 jobs, or 2 workflows or agent runs. Workflows have 5 steps each. */
  ratePerSec?: number;
  /** Faults per minute. */
  intensity: number;
  /** Job options to mix in. Defaults to all the adapter supports, except the concurrency limit. */
  options?: JobOption[];
  jobDurationMs?: number;
  concurrencyLimit?: number;
  steps?: number;
  /** For agent runs. */
  style?: AgentStyle;
  topologies?: string[];
  /** How long to wait for the system to finish its work after the last heal. */
  drainTimeoutMs: number;
  /** Use exactly these faults and do not generate any. */
  schedule?: FaultEvent[];
}

export interface RunMeta {
  runId: string;
  system: string;
  startedAt: string;
  finishedAt: string;
  options: Omit<RunOptions, 'schedule'>;
  /** The schedule was given, not generated from the seed. */
  explicitSchedule: boolean;
  workload: WorkloadParams;
  nodes: Node[];
  capabilities: Omit<Capabilities, 'clock'>;
  images: Record<string, { image: string; id: string; digests: string[] }>;
  host: Record<string, string | number>;
  faultline: { commit: string; dirty: boolean };
  /** True if the system finished all its work before the drain timeout. */
  drained: boolean;
  /**
   * Share of the time under load in which some process on the host had to wait for
   * CPU, disk or memory, in percent. Missing where the kernel does not measure it.
   */
  pressure?: Pressure;
  /** Anything that went wrong with the harness itself. Findings are suspect if this is not empty. */
  problems: string[];
}

export interface RunResult {
  dir: string;
  meta: RunMeta;
  history: HistoryEvent[];
  ledger: LedgerRow[];
  faults: FaultEvent[];
}

export const runsDir = join(repoRoot, 'runs');

function newRunId(system: string): string {
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(2, 14);
  return `${system}-${stamp}-${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`;
}

function gitState(): { commit: string; dirty: boolean } {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  try {
    return { commit: git('rev-parse', 'HEAD'), dirty: git('status', '--porcelain') !== '' };
  } catch {
    return { commit: 'unknown', dirty: true };
  }
}

/** Read every node's event file. A line torn by a SIGKILL is skipped and reported. */
export function readEvents(dir: string): { events: HistoryEvent[]; torn: number } {
  const events: HistoryEvent[] = [];
  let torn = 0;
  if (!existsSync(dir)) return { events, torn };
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
    for (const line of readFileSync(join(dir, file), 'utf8').split('\n')) {
      if (line === '') continue;
      try {
        events.push(historyEvent.parse(JSON.parse(line)));
      } catch {
        torn++;
      }
    }
  }
  return { events, torn };
}

export async function run(
  options: RunOptions,
  signal?: AbortSignal,
  say: (message: string) => void = () => undefined,
  adapter: Adapter = findAdapter(options.system),
): Promise<RunResult> {
  const kind = options.workload ?? adapter.workloads[0]!;
  if (!adapter.workloads.includes(kind)) {
    throw new Error(`${adapter.system} does not run the ${kind} workload`);
  }
  const faults = parseFaults(options.faults);

  const docker = await connect();
  say(`preparing the ${adapter.system} image`);
  const image = await ensureImage(docker, adapter);
  signal?.throwIfAborted();

  const runId = newRunId(adapter.system);
  const dir = join(runsDir, runId);
  const eventsDir = join(dir, 'events');
  mkdirSync(eventsDir, { recursive: true });
  // Containers write here as root. Let the host user clean up afterwards.
  chmodSync(eventsDir, 0o777);

  const startedAt = new Date().toISOString();
  const topologies = options.topologies ?? [];
  const faultTypes = new Set([...faults, ...(options.schedule ?? [])].map((f) => f.type));
  const cluster = new Cluster({
    docker,
    adapter,
    runId,
    runDir: dir,
    image,
    topologies,
    workload: kind,
    faultTypes,
  });
  const problems: string[] = [];
  let saveLogs = true;
  try {
    const nodes = await cluster.plan();
    const schedule =
      options.schedule ??
      generateSchedule({
        seed: options.seed,
        durationMs: options.durationMs,
        faults,
        intensity: options.intensity,
        nodes,
      });
    writeFileSync(join(dir, 'faults.jsonl'), toJsonl(schedule));

    say(`starting ${runId}`);
    await cluster.up();
    signal?.throwIfAborted();
    const control = new ControlClient(await cluster.hostPort('control', 8080));
    const { clock, ...capabilities } = await until(
      'the control endpoint',
      60_000,
      () => control.capabilities(),
      signal,
    );
    const drift = clock.mono - monoUs();

    const supported = options.options ?? capabilities.options.filter((o) => o !== 'concurrencyLimit');
    const unsupported = supported.filter((o) => !capabilities.options.includes(o));
    if (unsupported.length > 0) {
      throw new Error(`${adapter.system} does not support: ${unsupported.join(', ')}`);
    }
    const workload: WorkloadParams = {
      kind,
      seed: options.seed,
      ratePerSec: options.ratePerSec ?? (kind === 'jobs' ? 10 : 2),
      durationMs: options.durationMs,
      options: supported,
      ...(options.jobDurationMs === undefined ? {} : { jobDurationMs: options.jobDurationMs }),
      ...(options.concurrencyLimit === undefined ? {} : { concurrencyLimit: options.concurrencyLimit }),
      ...(options.steps === undefined ? {} : { steps: options.steps }),
      ...(kind === 'agents' && { style: options.style ?? 'recommended' }),
    };
    await control.setup(generateWorkload(workload));

    say(`running ${kind} with ${schedule.length} faults`);
    const nemesis = new Nemesis(cluster);
    const pressure = watchPressure();
    await control.startWorkload();
    await Promise.all([nemesis.run(schedule, signal), sleep(options.durationMs, signal)]);
    const pressed = pressure();
    say('healing and draining');
    await nemesis.heal();
    problems.push(...nemesis.problems);

    let drained = true;
    try {
      await until(
        'the system to finish its work',
        options.drainTimeoutMs,
        async () => (await control.stopWorkload({ final: false })).outstanding === 0,
        signal,
        1000,
      );
    } catch (error) {
      signal?.throwIfAborted();
      drained = false;
      say(errorText(error));
    }
    // A quiet period, so that stray late executions are still recorded.
    await sleep(3000, signal);
    await until(
      'the final states',
      30_000,
      () => control.stopWorkload({ final: true }).then(() => true),
      signal,
    );
    await control.teardown();

    const ledger = await exportLedger(await cluster.hostPort('witness', 5432));
    const images = await cluster.images();
    await cluster.down(join(dir, 'logs'));
    saveLogs = false;

    const { events, torn } = readEvents(eventsDir);
    if (torn > 0) problems.push(`${torn} torn history lines were skipped`);
    const history = [...events, ...nemesis.log.map((e) => ({ ...e, mono: e.mono + drift }))].sort(
      (a, b) => a.mono - b.mono,
    );
    rmSync(eventsDir, { recursive: true, force: true });

    const { schedule: explicit, ...plain } = options;
    const cpu = cpus();
    const meta: RunMeta = {
      runId,
      system: adapter.system,
      startedAt,
      finishedAt: new Date().toISOString(),
      options: plain,
      explicitSchedule: explicit !== undefined,
      workload,
      nodes,
      capabilities,
      images,
      host: {
        kernel: release(),
        arch: process.arch,
        cpu: cpu[0]?.model ?? 'unknown',
        cores: cpu.length,
        memoryMb: Math.round(totalmem() / 1024 / 1024),
        docker: ((await docker.version()) as { Version: string }).Version,
      },
      faultline: gitState(),
      drained,
      ...(pressed && { pressure: pressed }),
      problems,
    };
    writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
    writeFileSync(join(dir, 'history.jsonl'), toJsonl(history));
    writeFileSync(join(dir, 'ledger.jsonl'), toJsonl(ledger));
    return { dir, meta, history, ledger, faults: schedule };
  } finally {
    await cluster.down(saveLogs ? join(dir, 'logs') : undefined);
  }
}
