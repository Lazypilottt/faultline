import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  properties,
  propertyNames,
  whyNot,
  type Anomaly,
  type Evidence,
  type Finding,
  type Guarantees,
  type Property,
  type Report,
} from '@faultline/checkers';
import { agentStyles, type FaultEvent, type HistoryEvent } from '@faultline/protocol';
import { parse } from 'yaml';
import { z } from 'zod';
import { findAdapter } from './adapters.ts';
import { checkRun, guaranteesFor, loadRun } from './check.ts';
import { findingKey, type Reproducer } from './repro.ts';
import { runsDir, type RunMeta } from './run.ts';
import { repoRoot } from './util.ts';

export const triageClasses = [
  'harness bug',
  'documented behaviour',
  'misconfiguration',
  'suspected violation',
  // Only for the positive controls, which are Faultline's own.
  'planted bug',
] as const;

/** `reports/<system>/triage.yaml`: what a person concluded about each finding. */
export const triage = z.strictObject({
  findings: z
    .record(z.string(), z.strictObject({ class: z.enum(triageClasses), note: z.string() }))
    .default({}),
  recommendations: z.array(z.string()).default([]),
  /** What the maintainers want readers to know, in their own words. */
  response: z.string().optional(),
});
export type Triage = z.infer<typeof triage>;

export interface ReportRun {
  meta: RunMeta;
  report: Report;
  faults: readonly FaultEvent[];
  history: readonly HistoryEvent[];
  reproducer?: Reproducer;
}

export interface ReportInput {
  title: string;
  system: string;
  /** Where the adapter is, seen from the root of the repository. */
  dir: string;
  runs: readonly ReportRun[];
  /** Runs left out because something went wrong with the harness itself. */
  excluded: number;
  guarantees: Guarantees | undefined;
  triage: Triage;
}

const table = (head: readonly string[], rows: readonly (readonly (string | number)[])[]) =>
  [head, head.map(() => '---'), ...rows]
    .map((row) => `| ${row.map((c) => String(c).replaceAll('|', '\\|').replaceAll('\n', ' ')).join(' | ')} |`)
    .join('\n');
const uniq = <T>(values: readonly T[]) => [...new Set(values)];
const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
const count = (n: number, noun: string) => `${n.toLocaleString('en')} ${noun}${n === 1 ? '' : 's'}`;
const dollars = (value: number, perDollar: number) =>
  `$${(value / perDollar).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const minutes = (ms: number) => `${(ms / 60_000).toLocaleString('en', { maximumFractionDigits: 1 })} min`;
const percent = (part: number, whole: number) =>
  whole === 0 ? '–' : `${((100 * part) / whole).toFixed(part === 0 ? 0 : 3)}%`;

const isWorker = (node: string) => node.startsWith('worker');

/** What was done to a run, for example `kill + restart-db`, or `kill (engine)` if it was not a worker. */
export const mixOf = (faults: readonly FaultEvent[]) =>
  uniq(
    faults.map(({ type, targets }) =>
      (type === 'kill' || type === 'pause') && !targets.some(isWorker)
        ? `${type} (${targets.join(', ')})`
        : type,
    ),
  )
    .sort()
    .join(' + ') || 'none';

/**
 * A violation stays confidential unless a person has blamed the harness or the
 * setup for it. "Documented behaviour" is not enough: that verdict may have been
 * given to harmless cases of the same finding. If the documentation really allows
 * it, the guarantee file has to say so, and then it is a measurement.
 */
export const isConfidential = (f: Pick<Finding, 'property' | 'category' | 'kind'>, t: Triage) => {
  const verdict = t.findings[findingKey(f)]?.class;
  if (verdict === 'suspected violation') return true;
  const explained = verdict === 'harness bug' || verdict === 'misconfiguration' || verdict === 'planted bug';
  return f.kind === 'violation' && !explained;
};

/** What the mock APIs saw happen, in words. */
const apiCall = (e: Extract<Evidence, { type: 'effect' }>) => {
  const again = e.attempt > 1 ? `, time ${e.attempt}` : '';
  if (e.kind === 'llm') return `the LLM is called for ${e.job_or_step_id}${again}`;
  if (e.kind !== 'charge') return undefined;
  return `the customer is charged ${dollars(Number(e.data?.amountCents), 100)} for ${e.job_or_step_id}${again}`;
};

const isEffect = (e: Evidence): e is Extract<Evidence, { type: 'effect' }> => 'effect_id' in e;

interface Line {
  mono: number;
  text: string;
  fault?: boolean;
}

/** Shorten long stretches in which nothing but faults happened. */
function fold(lines: readonly Line[]): Line[] {
  const folded: Line[] = [];
  for (let i = 0; i < lines.length;) {
    let end = i;
    while (lines[end]?.fault) end++;
    if (end - i > 6) {
      const text = `[fault] ${end - i - 4} more lines about faults left out`;
      folded.push(...lines.slice(i, i + 2), { mono: lines[i + 2]!.mono, text }, ...lines.slice(end - 2, end));
      i = end;
    } else folded.push(lines[i++]!);
  }
  return folded;
}

/**
 * An anomaly told as a sequence of events, with the faults around it that hit
 * a worker in the story, or a database or server.
 */
export function timeline(run: ReportRun, anomaly: Anomaly): string {
  const zero = run.history.find((e) => e.op === 'marker' && e.id === 'workload')?.mono ?? 0;
  const lines: Line[] = [];
  for (const e of anomaly.evidence) {
    const api = isEffect(e) && apiCall(e);
    if (api) lines.push({ mono: e.mono_start, text: api });
    else if (isEffect(e)) {
      const what = `${e.job_or_step_id} attempt ${e.attempt}`;
      lines.push({ mono: e.mono_start, text: `${e.worker} starts ${what}` });
      if (e.mono_end !== null) {
        lines.push({
          mono: e.mono_end,
          text: `${e.worker} ${e.outcome === 'ok' ? 'completes' : 'fails'} ${what}`,
        });
      } else lines.push({ mono: e.mono_start + 1, text: `${e.worker} never finishes ${what}` });
    } else if (e.op === 'final') {
      const state = typeof e.data?.state === 'string' ? e.data.state : 'unknown';
      lines.push({ mono: e.mono, text: `the system reports ${e.id} as ${state}` });
    } else if (e.phase === 'invoke') lines.push({ mono: e.mono, text: `${e.op} ${e.id} sent` });
    else {
      const answer = { ok: 'acknowledged', fail: 'rejected', info: 'outcome unknown' }[e.phase];
      lines.push({ mono: e.mono, text: `${e.op} ${e.id} ${answer}` });
    }
  }
  const times = lines.map((l) => l.mono);
  const from = Math.min(...times) - 2e6;
  const to = Math.max(...times);
  const events = run.history.filter((e) => e.op === 'fault' && e.phase === 'ok');
  const involved = new Set(anomaly.evidence.map((e) => (isEffect(e) ? e.worker : e.node)));
  for (const { id, type, targets } of run.faults) {
    if (targets.every((t) => isWorker(t) && !involved.has(t))) continue;
    const at = (action: string) => events.find((e) => e.id === id && e.data?.action === action)?.mono;
    const [start, end] = [at('apply'), at('undo')];
    if (start === undefined || start > to || (end ?? Infinity) < from) continue;
    lines.push({ mono: start, text: `[fault] ${type} on ${targets.join(', ')}`, fault: true });
    if (end !== undefined && end <= to) {
      lines.push({ mono: end, text: `[fault] ${type} on ${targets.join(', ')} is over`, fault: true });
    }
  }
  return fold(lines.sort((a, b) => a.mono - b.mono))
    .map((l) => `${((l.mono - zero) / 1e6).toFixed(3).padStart(9)} s  ${l.text}`)
    .join('\n');
}

const addUp = (stats: readonly unknown[]) => {
  const total: Record<string, number> = {};
  for (const s of stats) {
    for (const [k, v] of Object.entries((s ?? {}) as Record<string, number>)) total[k] = (total[k] ?? 0) + v;
  }
  return total;
};

export function findingGroups(runs: readonly ReportRun[]) {
  const groups = new Map<string, { run: ReportRun; finding: Finding }[]>();
  for (const run of runs) {
    for (const finding of run.report.findings) {
      const key = findingKey(finding);
      groups.set(key, [...(groups.get(key) ?? []), { run, finding }]);
    }
  }
  return groups;
}

/** Reports are in `reports/<system>/`. Our own systems have their documentation in this repository. */
const link = (target: string) => (/^https?:/.test(target) ? target : `../../${target}`);
const docs = (url: string) => `[docs](${link(url)})`;

function setupSection({ runs, dir }: ReportInput): string {
  const { meta } = runs[0]!;
  const versions = uniq(runs.map((r) => r.meta.capabilities.version));
  const images = uniq(
    runs.flatMap((r) => Object.values(r.meta.images).flatMap((i) => i.digests.slice(0, 1))),
  );
  const hosts = uniq(
    runs.map(({ meta: { host: h } }) => `${h.cpu}, ${h.cores} cores, ${h.memoryMb} MB, Linux ${h.kernel}`),
  );
  return [
    `- **Version:** ${versions.join(', ')}`,
    `- **Images:** ${images.map((i) => `\`${i}\``).join(', ') || 'built locally'}`,
    `- **Nodes:** ${meta.nodes.map((n) => `${n.name} (${n.role})`).join(', ')}`,
    `- **Host:** ${hosts.join('; ')}`,
    `- **Adapter:** [${dir}](${link(dir)})`,
    '',
    'Configuration:',
    '',
    '```json',
    JSON.stringify(meta.capabilities.config, null, 2),
    '```',
  ].join('\n');
}

function promisesSection(g: Guarantees | undefined): string {
  if (!g) return 'There is no guarantee file for this system, so nothing here is judged.';
  const quote = (q: { quote: string; url: string }) => `“${q.quote}” (${docs(q.url)})`;
  const parts = [
    'Each claim is judged only as far as the documentation makes it.',
    table(
      ['Claim', 'What is checked', 'Documentation'],
      g.claims.map((c) => [
        c.id,
        properties[c.property],
        quote(c) + (c.conditions.note ? ` _${c.conditions.note}_` : ''),
      ]),
    ),
  ];
  if (g.allowances.length > 0) {
    parts.push(
      'Behaviour the documentation allows, which is measured and not judged:',
      g.allowances.map((a) => `- \`${a.property}\`: ${quote(a)}`).join('\n'),
    );
  }
  if (g.ambiguities.length > 0) {
    parts.push(
      'Where the documentation can be read in more than one way:',
      g.ambiguities.map((a) => `- **${a.topic}.** ${quote(a)} ${a.note}`).join('\n'),
    );
  }
  return parts.join('\n\n');
}

function volumeSection({ runs, excluded }: ReportInput): string {
  const mixes = uniq(runs.map((r) => mixOf(r.faults))).sort();
  const rows = mixes.map((mix) => {
    const own = runs.filter((r) => mixOf(r.faults) === mix);
    const requests = own.flatMap((r) =>
      r.history.filter((e) => e.phase === 'invoke' && (e.op === 'enqueue' || e.op === 'start_workflow')),
    );
    return [
      mix,
      own.length,
      minutes(sum(own.map((r) => r.meta.options.durationMs))),
      requests.length.toLocaleString('en'),
      sum(own.map((r) => r.faults.length)),
      own.filter((r) => !r.meta.drained).length,
    ];
  });
  const total = sum(runs.map((r) => r.meta.options.durationMs));
  return [
    `${count(runs.length, 'run')}, ${minutes(total)} under load in total, seeds ` +
      `${uniq(runs.map((r) => r.meta.options.seed))
        .sort((a, b) => a - b)
        .join(', ')}.` +
      (excluded > 0 ? ` ${count(excluded, 'more run')} left out because of a problem in the harness.` : ''),
    table(
      ['Faults', 'Runs', 'Time under load', 'Requests', 'Faults injected', 'Unfinished at the end'],
      rows,
    ),
  ].join('\n\n');
}

export interface Assessment {
  property: Property;
  checked: number;
  /**
   * - `held`: some runs were about a claim, and none of them broke it
   * - `measured`: no claim covers what was measured
   * - `disclosure`: the maintainers are looking at it
   * - `explained`: a claim was broken, but by the harness or the setup
   */
  state: 'held' | 'measured' | 'disclosure' | 'explained';
  /** Anomalies that no claim rules out. */
  expected: number;
}

/** What all the runs together say about each property. */
export function assess({ runs, guarantees, triage: t }: Pick<ReportInput, 'runs' | 'guarantees' | 'triage'>) {
  return propertyNames.flatMap((property): Assessment[] => {
    const checked = sum(runs.map((r) => r.report.checks.find((c) => c.property === property)?.checked ?? 0));
    if (checked === 0) return [];
    const found = runs.flatMap((r) => r.report.findings.filter((f) => f.property === property));
    const tested = guarantees?.claims.some(
      (c) =>
        c.property === property &&
        runs.some(
          ({ meta, faults }) => !whyNot(c, { ...meta.workload, workload: meta.workload.kind, faults }),
        ),
    );
    let state: Assessment['state'] = tested ? 'held' : 'measured';
    if (found.some((f) => isConfidential(f, t))) state = 'disclosure';
    else if (found.some((f) => f.kind === 'violation')) state = 'explained';
    const expected = state === 'disclosure' ? 0 : sum(found.map((f) => f.count));
    return [{ property, checked, state, expected }];
  });
}

function resultsSection(input: ReportInput): string {
  const verdicts = {
    held: 'held in every run',
    measured: 'measured only, no claim about these runs',
    disclosure: '**under disclosure**',
    explained: 'see findings',
  };
  return table(
    ['Property', 'Items checked', 'Result', 'Expected anomalies', 'Rate'],
    assess(input).map(({ property, checked, state, expected }) => [
      properties[property],
      checked.toLocaleString('en'),
      verdicts[state],
      ...(state === 'disclosure' ? ['–', '–'] : [expected, percent(expected, checked)]),
    ]),
  );
}

function distributionsSection({ runs, triage: t }: ReportInput): string {
  const parts: string[] = [];
  const hidden = (property: string) =>
    runs.some((r) => r.report.findings.some((f) => f.property === property && isConfidential(f, t)));
  const mixes = uniq(runs.map((r) => mixOf(r.faults))).sort();
  const stats = (mix: string, property: string, stat: string) =>
    runs
      .filter((r) => mixOf(r.faults) === mix)
      .map((r) => r.report.checks.find((c) => c.property === property)?.stats[stat])
      .filter((s) => s !== undefined);
  const histogram = (title: string, property: string, stat: string) => {
    if (hidden(property)) return;
    const byMix = mixes.map((mix) => [mix, addUp(stats(mix, property, stat))] as const);
    const columns = uniq(byMix.flatMap(([, h]) => Object.keys(h))).sort((a, b) => Number(a) - Number(b));
    if (columns.length === 0) return;
    parts.push(
      `**${title}**`,
      table(
        ['Faults', ...columns],
        byMix.map(([mix, h]) => [mix, ...columns.map((c) => h[c] ?? 0)]),
      ),
    );
  };
  histogram('Completions per job', 'at_most_n_runs', 'completionsPerJob');
  histogram('Executions per job, failed and interrupted ones included', 'at_most_n_runs', 'executionsPerJob');
  histogram('Completions per workflow step', 'activity_runs', 'completionsPerStep');
  histogram('Executions per workflow step, interrupted ones included', 'activity_runs', 'executionsPerStep');

  const late = mixes.flatMap((mix) => {
    const found = stats(mix, 'no_early_start', 'latenessMs') as Record<string, number>[];
    const usable = found.filter((s) => s.p50 !== undefined);
    if (usable.length === 0) return [];
    const range = (k: string) => {
      const values = usable.map((s) => s[k]!);
      const [low, high] = [Math.min(...values), Math.max(...values)];
      return low === high ? low : `${low} to ${high}`;
    };
    return [[mix, usable.length, range('p50'), range('p95'), range('p99'), range('max')]];
  });
  if (late.length > 0 && !hidden('no_early_start')) {
    parts.push(
      '**How late delayed jobs start, in ms** (lowest to highest over the runs)',
      table(['Faults', 'Runs', 'Median', '95%', '99%', 'Latest'], late),
    );
  }
  return parts.join('\n\n') || 'Nothing to show.';
}

/** How much was paid twice, for each way of writing the agent. */
function agentsSection({ runs, guarantees }: ReportInput): string | undefined {
  const rows = agentStyles.flatMap((style) => {
    const own = runs.filter((r) => r.meta.workload.kind === 'agents' && r.meta.workload.style === style);
    if (own.length === 0) return [];
    const total = (property: string, stat: string) =>
      sum(own.map((r) => Number(r.report.checks.find((c) => c.property === property)?.stats[stat] ?? 0)));
    const crashes = total('charged_once', 'crashes');
    const per100 = (n: number) => (crashes === 0 ? '–' : ((100 * n) / crashes).toFixed(1));
    const [calls, charges] = [
      total('llm_calls_once', 'repeatedCalls'),
      total('charged_once', 'extraCharges'),
    ];
    const agents = sum(own.map((r) => r.report.checks.find((c) => c.property === 'charged_once')!.checked));
    return [
      [
        style,
        uniq(own.map((r) => mixOf(r.faults))).join('; '),
        agents.toLocaleString('en'),
        crashes,
        `${calls} (${per100(calls)})`,
        dollars(total('llm_calls_once', 'wastedMicroUsd'), 1e6),
        `${charges} (${per100(charges)})`,
        dollars(total('charged_once', 'extraCents'), 100),
      ],
    ];
  });
  if (rows.length === 0) return undefined;
  const advice = (guarantees?.recommendations ?? []).map(
    (r) => `- “${r.quote}” (${docs(r.url)})${r.note ? ` ${r.note}` : ''}`,
  );
  return [
    'An agent makes a plan, looks up an order, charges a customer and writes a confirmation. The LLM and the ' +
      'payments API are mocks that record every request. In the naive style the whole agent is one step and the ' +
      'charge has no idempotency key. In the recommended style every action is a step of its own and the charge ' +
      'has a key, following the documentation:',
    advice.join('\n'),
    table(
      [
        'Style',
        'Faults',
        'Agent runs',
        'Worker crashes',
        'LLM calls paid again (per 100 crashes)',
        'Wasted on them',
        'Extra charges (per 100 crashes)',
        'Overcharged',
      ],
      rows,
    ),
  ].join('\n\n');
}

function findingsSection(input: ReportInput): string {
  const parts: string[] = [];
  for (const [key, found] of findingGroups(input.runs)) {
    if (found.some(({ finding }) => isConfidential(finding, input.triage))) {
      parts.push(`### Under disclosure\n\nOne finding is being discussed with the maintainers.`);
      continue;
    }
    const { finding } = found[0]!;
    const verdict = input.triage.findings[key];
    // The anomaly with the least evidence is the quickest to follow.
    const [shortest] = found
      .flatMap(({ run, finding: f }) => f.examples.map((example) => ({ run, example })))
      .sort((a, b) => a.example.evidence.length - b.example.evidence.length);
    const total = sum(found.map((f) => f.finding.count));
    parts.push(
      `### ${key}`,
      [
        `- **Seen:** ${count(total, 'time')} in ${found.length} of ${count(input.runs.length, 'run')}`,
        `- **Under:** ${uniq(found.map((f) => mixOf(f.run.faults))).join('; ')}`,
        `- **Triage:** ${verdict ? `${verdict.class}. ${verdict.note}` : 'not triaged yet'}`,
        ...(finding.because ? [`- **Why it is not a violation:** ${finding.because}`] : []),
      ].join('\n'),
    );
    if (shortest) {
      parts.push(
        `Example, from run \`${shortest.run.meta.runId}\` (seed ${shortest.run.meta.options.seed}): ${shortest.example.summary}.`,
        `\`\`\`text\n${timeline(shortest.run, shortest.example)}\n\`\`\``,
      );
    }
    const reproducer = found.map((f) => f.run.reproducer).find((r) => r?.finding === key);
    if (reproducer) {
      const faults = reproducer.schedule.map(
        (e) => `- at ${e.at} ms: ${e.type} on ${e.targets.join(', ')} for ${e.durationMs} ms`,
      );
      parts.push(
        `Smallest fault schedule that still triggers it, down from ${count(reproducer.shrunkFrom?.faults ?? 0, 'fault')}:`,
        faults.join('\n') || '- no faults at all',
      );
    }
  }
  return parts.join('\n\n') || 'No anomalies of any kind.';
}

export function buildReport(input: ReportInput, { draft = true } = {}): string {
  const [first] = input.runs;
  if (!first) throw new Error(`there are no usable runs of ${input.system}`);
  const commits = uniq(input.runs.map((r) => r.meta.faultline.commit.slice(0, 12)));
  const recommendations = input.triage.recommendations.map((r) => `- ${r}`).join('\n');
  const agents = agentsSection(input);
  const { response } = input.triage;
  const banner = '\n> **Draft, not published.** The maintainers have not seen this yet. Do not share it.\n';
  return `# ${input.title}: ${draft ? 'draft report' : 'report'}
${draft ? banner : ''}${response ? `\n## Response from the maintainers\n\n${response}\n` : ''}
## Setup

${setupSection(input)}

## What the documentation promises

${promisesSection(input.guarantees)}

## Runs

${volumeSection(input)}

## Results

${resultsSection(input)}

"Held" means that no run broke the promise. It does not prove that none ever will.

## Distributions

${distributionsSection(input)}
${agents ? `\n## Agent runs\n\n${agents}\n` : ''}
## Findings

${findingsSection(input)}

## Recommendations for operators

${recommendations || 'None yet.'}

## Reproduce

Check out Faultline at ${commits.map((c) => `\`${c}\``).join(' or ')} and repeat any run with its own workload and faults:

\`\`\`bash
pnpm faultline repro <run>
\`\`\`

A seed fixes the workload and the fault schedule, but not every interleaving, so timings differ between runs.
`;
}

export function readTriage(system: string): Triage {
  const path = join(repoRoot, 'reports', system, 'triage.yaml');
  if (!existsSync(path)) return triage.parse({});
  const parsed = triage.safeParse(parse(readFileSync(path, 'utf8')) ?? {});
  if (!parsed.success) throw new Error(`${path}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

function loadReportRuns(system: string): { runs: ReportRun[]; excluded: number } {
  const runs: ReportRun[] = [];
  let excluded = 0;
  for (const id of existsSync(runsDir) ? readdirSync(runsDir).sort() : []) {
    if (!id.startsWith(`${system}-`) || !existsSync(join(runsDir, id, 'meta.json'))) continue;
    const saved = loadRun(id);
    if (saved.meta.system !== system) continue;
    if (saved.meta.problems.length > 0) {
      excluded++;
      continue;
    }
    const path = join(saved.dir, 'reproducer.json');
    runs.push({
      meta: saved.meta,
      faults: saved.faults,
      history: saved.history,
      report: checkRun(saved),
      ...(existsSync(path) && { reproducer: JSON.parse(readFileSync(path, 'utf8')) as Reproducer }),
    });
  }
  return { runs, excluded };
}

export interface WrittenReport {
  path: string;
  runs: number;
  /** Findings kept out of the draft, and where their details went. */
  confidential: { finding: string; path: string }[];
  untriaged: string[];
}

export function loadReportInput(system: string): ReportInput {
  const adapter = findAdapter(system);
  return {
    title: adapter.title,
    system: adapter.system,
    dir: relative(repoRoot, adapter.dir),
    ...loadReportRuns(adapter.system),
    guarantees: guaranteesFor(adapter.system),
    triage: readTriage(adapter.system),
  };
}

/** Write `reports/<system>/draft.md`, and a private file for every finding that must stay private. */
export function writeReport(system: string): WrittenReport {
  const input = loadReportInput(system);
  const dir = join(repoRoot, 'reports', input.system);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'draft.md');
  writeFileSync(path, buildReport(input));

  const confidential: WrittenReport['confidential'] = [];
  const untriaged: string[] = [];
  for (const [key, found] of findingGroups(input.runs)) {
    if (!input.triage.findings[key]) untriaged.push(key);
    if (!found.some(({ finding }) => isConfidential(finding, input.triage))) continue;
    const privateDir = join(repoRoot, 'private', 'disclosures');
    mkdirSync(privateDir, { recursive: true });
    const file = join(privateDir, `${input.system}-${key.replace('/', '-')}.md`);
    // Never overwrite: a person may have edited it.
    if (!existsSync(file)) writeFileSync(file, disclosure(input, key, found));
    confidential.push({ finding: key, path: relative(repoRoot, file) });
  }
  return { path, runs: input.runs.length, confidential, untriaged };
}

function disclosure(
  input: ReportInput,
  key: string,
  found: readonly { run: ReportRun; finding: Finding }[],
): string {
  const { claim } = found.find((f) => f.finding.claim)?.finding ?? {};
  const examples = found
    .slice(0, 3)
    .flatMap(({ run, finding }) =>
      finding.examples
        .slice(0, 1)
        .map((e) => `### ${run.meta.runId}\n\n${e.summary}\n\n\`\`\`text\n${timeline(run, e)}\n\`\`\``),
    );
  const reproducer = found.map((f) => f.run.reproducer).find((r) => r?.finding === key);
  return `# ${input.title}: ${key}

**Private until disclosed.** Suspected, not confirmed. Rule out a harness bug and a misconfiguration first.

- **Version:** ${uniq(found.map((f) => f.run.meta.capabilities.version)).join(', ')}
- **Seen:** in ${found.length} of ${count(input.runs.length, 'run')}
${claim ? `- **Documentation:** “${claim.quote}” (${claim.url})\n` : ''}
## Configuration

\`\`\`json
${JSON.stringify(input.runs[0]!.meta.capabilities.config, null, 2)}
\`\`\`

## Timelines

${examples.join('\n\n')}

## Reproducer

${
  reproducer
    ? `\`\`\`json\n${JSON.stringify(reproducer, null, 2)}\n\`\`\``
    : `Run \`pnpm faultline shrink ${found[0]!.run.meta.runId} --finding ${key}\` first, then \`repro\` for the rate.`
}
`;
}
