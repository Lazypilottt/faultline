import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkExpectations, type ExpectationReport } from '@faultline/checkers';
import type { FaultEvent, FaultType } from '@faultline/protocol';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import type { Adapter } from './adapters.ts';
import { roleLabel, runLabel } from './docker.ts';
import { parseFaults } from './nemesis/index.ts';
import { dataLabel, portLabel } from './overlays.ts';
import { overloadWarnings } from './pressure.ts';
import { run, type RunResult } from './run.ts';
import { parseDuration, repoRoot } from './util.ts';

const duration = z.string().transform((text, ctx) => {
  try {
    return parseDuration(text);
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: (error as Error).message });
    return z.NEVER;
  }
});
const command = z.union([z.string(), z.array(z.string())]);
const environment = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({});
const nodeName = z
  .string()
  .regex(/^[a-z][a-z0-9-]*$/)
  .refine((name) => !/^(worker(-\d+)?|control|producer|recorder|witness|toxiproxy|disk)$/.test(name), {
    error: 'this name is taken by a part of Faultline',
  });

const templates = {
  redis: { port: 6379, data: '/data' },
  postgres: { port: 5432, data: '/var/lib/postgresql/data' },
} as const;

const service = z
  .strictObject({
    /** A ready-made database with the settings that Faultline uses for its own runs. */
    template: z.enum(['redis', 'postgres']).optional(),
    image: z.string().optional(),
    command: command.optional(),
    environment,
    /** What faults can aim at: `kill:server` or `kill:db`. */
    role: z.enum(['db', 'server']).optional(),
    /** Where workers connect. Needed for latency and dropped connections. */
    port: z.number().int().positive().optional(),
    /** A shell command that succeeds once the service is ready. */
    healthcheck: z.string().optional(),
    dependsOn: z.array(z.string()).default([]),
  })
  .refine((s) => s.template ?? s.image, { error: 'give either a template or an image' });

const effect = z
  .strictObject({
    atLeast: z.number().int().nonnegative().default(1),
    atMost: z.number().int().positive().optional(),
  })
  .refine((e) => e.atMost === undefined || e.atLeast <= e.atMost, {
    error: 'atLeast must not be above atMost',
  });

/** Faults that work on any image with a shell. The others need tools that only Faultline's own images have. */
const possible: readonly FaultType[] = ['kill', 'pause', 'restart-db', 'latency', 'drop-connections'];
const faults = z.string().superRefine((text, ctx) => {
  try {
    const bad = parseFaults(text).find((f) => !possible.includes(f.type));
    if (bad) ctx.addIssue(`${bad.type} is not possible in CI mode. Choose from: ${possible.join(', ')}`);
  } catch (error) {
    ctx.addIssue((error as Error).message);
  }
});

export const ciConfig = z
  .strictObject({
    name: z.string().min(1),
    /** What the code needs to run: databases, brokers, engines. */
    services: z.record(nodeName, service).default({}),
    /** The code under test. Its workers are what most faults hit. */
    worker: z.strictObject({
      image: z.string(),
      command: command.optional(),
      environment,
      replicas: z.number().int().min(1).max(10).default(3),
    }),
    /** Starts jobs and reports on them, over HTTP. Never faulted. */
    producer: z.strictObject({
      image: z.string(),
      command: command.optional(),
      environment,
      port: z.number().int().positive().default(3000),
    }),
    faults: faults.default('kill'),
    /** Faults per minute. */
    intensity: z.number().positive().default(8),
    duration: duration.default(60_000),
    seed: z.number().int().nonnegative().default(1),
    /** Jobs per second. */
    rate: z.number().positive().default(5),
    /** How long the recorder takes to answer a request, like a slow API. */
    effectDuration: duration.default(300),
    /** How long the work may take to finish after the last fault. */
    drainTimeout: duration.default(180_000),
    expect: z.strictObject({
      effects: z
        .record(z.string().regex(/^[\w-]+$/), effect)
        .refine((e) => Object.keys(e).length > 0, { error: 'expect at least one effect' }),
    }),
  })
  .superRefine((c, ctx) => {
    for (const [name, s] of Object.entries(c.services)) {
      const missing = s.dependsOn.find((d) => !(d in c.services));
      if (missing) ctx.addIssue(`services.${name}: there is no service "${missing}" to depend on`);
    }
  });
export type CiConfig = z.infer<typeof ciConfig>;

export function readCiConfig(path: string): CiConfig {
  const parsed = ciConfig.safeParse(parse(readFileSync(path, 'utf8')));
  if (!parsed.success) throw new Error(`${path}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/**
 * The cluster around a team's images. As in any Compose file, `${NAME}` is filled in
 * from the environment, except in a health check, which is a script of its own.
 */
export function ciCluster(config: CiConfig): { services: Record<string, object> } {
  const labels = (role: string, more: Record<string, string> = {}) => ({
    [runLabel]: '${FAULTLINE_RUN_ID}',
    [roleLabel]: role,
    ...more,
  });
  const text = (env: CiConfig['worker']['environment']) =>
    Object.fromEntries(Object.entries(env).map(([name, value]) => [name, String(value)]));
  const ready = (names: readonly string[]) =>
    Object.fromEntries(
      names.map((name) => {
        const s = config.services[name]!;
        const checked = s.template ?? s.healthcheck;
        return [name, { condition: checked ? 'service_healthy' : 'service_started' }];
      }),
    );
  const healthcheck = (test: string[]) => ({
    test,
    interval: '30s',
    start_period: '3m',
    start_interval: '1s',
    timeout: '5s',
    retries: 60,
  });
  const app = (part: CiConfig['worker'] | CiConfig['producer']) => ({
    image: part.image,
    init: true,
    ...(part.command && { command: part.command }),
    networks: ['system', 'witness'],
    stop_grace_period: '2s',
  });

  const services: Record<string, object> = {};
  for (const [name, s] of Object.entries(config.services)) {
    const { template } = s;
    const port = s.port ?? (template && templates[template].port);
    services[name] = {
      ...(template && { extends: { file: 'templates.yaml', service: template } }),
      ...(s.image && { image: s.image }),
      ...(s.command && { command: s.command }),
      init: true,
      labels: labels(s.role ?? (template ? 'db' : 'server'), {
        ...(port && { [portLabel]: String(port) }),
        ...(template && { [dataLabel]: templates[template].data }),
      }),
      networks: ['system'],
      environment: text(s.environment),
      ...(s.healthcheck && {
        healthcheck: healthcheck(['CMD-SHELL', s.healthcheck.replaceAll('$', '$$$$')]),
      }),
      ...(s.dependsOn.length > 0 && { depends_on: ready(s.dependsOn) }),
    };
  }
  const all = ready(Object.keys(config.services));
  services.recorder = {
    extends: { file: 'templates.yaml', service: 'mocks' },
    command: ['node', 'dist/recorder-main.js'],
    environment: {
      FAULTLINE_NODE: 'recorder',
      FAULTLINE_RECORDER_DELAY_MS: String(config.effectDuration),
    },
  };
  services.producer = {
    ...app(config.producer),
    labels: labels('helper'),
    environment: text(config.producer.environment),
    depends_on: all,
  };
  services.control = {
    extends: { file: 'templates.yaml', service: 'control' },
    environment: { FAULTLINE_PRODUCER_URL: `http://producer:${config.producer.port}` },
    depends_on: { producer: { condition: 'service_started' } },
  };
  for (let i = 1; i <= config.worker.replicas; i++) {
    services[`worker-${i}`] = {
      ...app(config.worker),
      labels: labels('worker'),
      environment: text(config.worker.environment),
      depends_on: { ...all, recorder: { condition: 'service_healthy' } },
    };
  }
  return { services };
}

export interface CiResult {
  ok: boolean;
  report: ExpectationReport;
  /** Anything that went wrong with the harness itself. */
  problems: string[];
  result: RunResult;
  faults: FaultEvent[];
  config: CiConfig;
}

/** The result as Markdown, which reads well in a terminal too. */
export function ciSummary({ ok, report, problems, result, faults, config }: CiResult): string {
  const { accepted, unconfirmed, refused, results, notes } = report;
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
  const kinds = new Map<string, number>();
  for (const f of faults) kinds.set(f.type, (kinds.get(f.type) ?? 0) + 1);
  const list = [...kinds].map(([type, n]) => `${n} × ${type}`).join(', ') || 'no faults';
  const lines = [
    `## Faultline: ${config.name} ${ok ? 'passed' : 'FAILED'}`,
    '',
    `${count(accepted, 'job')} accepted in ${config.duration / 1000} s under ${list} (seed ${config.seed}).` +
      (unconfirmed > 0 ? ` ${count(unconfirmed, 'request')} got no clear answer.` : '') +
      (refused > 0 ? ` ${count(refused, 'request')} was refused.`.replace('s was', 's were') : ''),
    '',
  ];
  if (accepted === 0) lines.push('- ❌ no job was accepted, so nothing was tested');
  for (const r of results) {
    lines.push(`- ${r.ok ? '✅' : '❌'} ${r.expected}${r.ok ? '' : `: broken by ${count(r.broken, 'job')}`}`);
    for (const e of r.examples) lines.push(`  - ${e}`);
    if (r.broken > r.examples.length) lines.push(`  - and ${r.broken - r.examples.length} more`);
  }
  for (const n of notes) lines.push(`- ⚠️ ${n}`);
  for (const p of problems) lines.push(`- ⚠️ ${p}`);
  lines.push('', `Everything that happened is in \`${result.dir}\`.`);
  return lines.join('\n');
}

export async function ci(
  config: CiConfig,
  signal?: AbortSignal,
  say?: (message: string) => void,
): Promise<CiResult> {
  mkdirSync(join(repoRoot, '.build'), { recursive: true });
  const dir = mkdtempSync(join(repoRoot, '.build', 'ci-'));
  const compose = join(dir, 'compose.yaml');
  writeFileSync(compose, stringify(ciCluster(config)));
  const adapter: Adapter = {
    system: 'ci',
    title: config.name,
    runtime: 'node',
    base: 'node:22-bookworm-slim',
    workloads: ['jobs'],
    compose,
    topologies: {},
    dir: join(repoRoot, 'packages/ci'),
  };
  try {
    const options = {
      system: 'ci',
      faults: config.faults,
      seed: config.seed,
      durationMs: config.duration,
      ratePerSec: config.rate,
      intensity: config.intensity,
      drainTimeoutMs: config.drainTimeout,
    };
    const result = await run(options, signal, say, adapter);
    const report = checkExpectations(result.history, result.ledger, config.expect);
    const faults = result.faults;
    const problems = [
      ...result.meta.problems.map((p) => `harness problem: ${p}`),
      ...overloadWarnings(result.meta.pressure),
    ];
    const ok = report.accepted > 0 && report.results.every((r) => r.ok);
    const outcome = { ok, report, problems, result, faults, config };
    writeFileSync(join(result.dir, 'findings.json'), `${JSON.stringify({ ok, ...report }, null, 2)}\n`);
    writeFileSync(join(result.dir, 'summary.md'), `${ciSummary(outcome)}\n`);
    return outcome;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** GitHub shows what is written to this file on the page of the workflow run. */
export function addToJobSummary(summary: string, env: NodeJS.ProcessEnv = process.env): void {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
}
