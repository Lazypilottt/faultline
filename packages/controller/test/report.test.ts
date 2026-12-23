import { guarantees, type Finding, type Report } from '@faultline/checkers';
import type { EffectRow, FaultEvent, HistoryEvent } from '@faultline/protocol';
import { expect, test } from 'vitest';
import { buildReport, isConfidential, mixOf, timeline, triage, type ReportRun } from '../src/report.ts';
import type { RunMeta } from '../src/run.ts';

const at = (seconds: number) => 1e9 + seconds * 1e6;
const event = (op: HistoryEvent['op'], phase: HistoryEvent['phase'], id: string, s: number, data = {}) => ({
  op,
  phase,
  id,
  mono: at(s),
  wall: 0,
  node: 'control',
  data,
});
const effect = (start: number, end: number | null, worker: string): EffectRow => ({
  type: 'effect',
  effect_id: `${start}`,
  job_or_step_id: 'job-7',
  kind: 'job',
  worker,
  started_at: 0,
  finished_at: end === null ? null : 0,
  attempt: 1,
  payload_hash: '',
  outcome: end === null ? null : 'ok',
  mono_start: at(start),
  mono_end: end === null ? null : at(end),
  data: null,
});

const faults: FaultEvent[] = [
  { id: 'fault-1', type: 'kill', at: 2000, durationMs: 1000, targets: ['worker-1'] },
  { id: 'fault-2', type: 'pause', at: 50_000, durationMs: 1000, targets: ['worker-2'] },
];
const enqueue = [event('enqueue', 'invoke', 'job-7', 1), event('enqueue', 'ok', 'job-7', 1.01)];
const history: HistoryEvent[] = [
  event('marker', 'ok', 'workload', 0),
  ...enqueue,
  event('fault', 'ok', 'fault-1', 2, { action: 'apply' }),
  event('fault', 'ok', 'fault-1', 3, { action: 'undo' }),
  event('fault', 'ok', 'fault-2', 50, { action: 'apply' }),
];

const finding = (kind: Finding['kind']): Finding => ({
  property: 'at_most_n_runs',
  category: 'duplicate',
  kind,
  severity: 'high',
  count: 2,
  ids: ['job-7'],
  examples: [
    {
      category: 'duplicate',
      ids: ['job-7'],
      summary: 'SECRET-SUMMARY',
      evidence: [...enqueue, effect(1.5, null, 'worker-1'), effect(32, 32.5, 'worker-2')],
    },
  ],
});

const makeRun = (kind: Finding['kind'], over: Partial<RunMeta> = {}): ReportRun => ({
  meta: {
    runId: 'demo-1',
    system: 'demo',
    options: { system: 'demo', faults: 'kill', seed: 3, durationMs: 60_000 },
    nodes: [{ name: 'worker-1', role: 'worker' }],
    workload: { kind: 'jobs' },
    capabilities: { version: '1.2.3', config: { lock: 30 } },
    images: { db: { image: 'postgres:16', id: 'x', digests: ['postgres@sha256:abc'] } },
    host: { cpu: 'cpu', cores: 4, memoryMb: 100, kernel: '6' },
    faultline: { commit: 'c'.repeat(40), dirty: false },
    drained: true,
    problems: [],
    ...over,
  } as unknown as RunMeta,
  faults,
  history,
  report: {
    system: 'demo',
    version: '1.2.3',
    findings: [finding(kind)],
    checks: [{ property: 'at_most_n_runs', checked: 1000, stats: { completionsPerJob: { 1: 998, 2: 2 } } }],
    warnings: [],
  } satisfies Report,
});

const source = { url: 'https://demo.dev/docs', retrieved: '2026-01-01' };
const input = (kind: Finding['kind'], verdicts: object = {}) => ({
  title: 'Demo',
  system: 'demo',
  dir: 'controls/demo',
  runs: [makeRun(kind)],
  excluded: 1,
  guarantees: guarantees.parse({
    system: 'demo',
    versions: '*',
    claims: [{ id: 'once', property: 'at_most_n_runs', quote: 'exactly | once', ...source }],
    allowances: [{ property: 'retry_bound', quote: 'Up to a point.', ...source, url: 'controls/README.md' }],
    ambiguities: [{ topic: 'Limits', quote: 'about ten', note: 'Read leniently.', ...source }],
  }),
  triage: triage.parse(verdicts),
});

test('a measurement is reported with its timeline, rate, triage and distribution', () => {
  const text = buildReport(
    input('measurement', {
      findings: {
        'at_most_n_runs/duplicate': { class: 'documented behaviour', note: 'Locks expire.' },
      },
      recommendations: ['Make jobs idempotent.'],
    }),
  );
  expect(text).toContain('Draft, not published');
  expect(text).toContain('“exactly \\| once” ([docs](https://demo.dev/docs))');
  expect(text).toContain('Read leniently.');
  expect(text).toContain('[controls/demo](../../controls/demo)');
  expect(text).toContain('“Up to a point.” ([docs](../../controls/README.md))');
  expect(text).toContain('| kill + pause | 1 | 1 min | 1 | 2 | 0 |');
  expect(text).toContain('1 more run left out');
  expect(text).toContain('| A job completes at most n times. | 1,000 | held in every run | 2 | 0.200% |');
  expect(text).toContain('| kill + pause | 998 | 2 |');
  expect(text).toContain('documented behaviour. Locks expire.');
  expect(text).toContain('- Make jobs idempotent.');
});

test.each([
  {},
  { findings: { 'at_most_n_runs/duplicate': { class: 'suspected violation', note: 'SECRET-NOTE' } } },
])('a violation stays out of the draft until it is triaged as something else (%j)', (verdicts) => {
  const text = buildReport(input('violation', verdicts));
  expect(text).toContain('under disclosure');
  expect(text).not.toContain('SECRET');
  expect(text).not.toContain('job-7');
  expect(text).not.toContain('998');
});

test('only blaming the harness or the setup makes a violation public', () => {
  const verdict = (c: string) =>
    triage.parse({ findings: { 'at_most_n_runs/duplicate': { class: c, note: '' } } });
  expect(isConfidential(finding('violation'), triage.parse({}))).toBe(true);
  expect(isConfidential(finding('violation'), verdict('suspected violation'))).toBe(true);
  expect(isConfidential(finding('violation'), verdict('documented behaviour'))).toBe(true);
  expect(isConfidential(finding('violation'), verdict('misconfiguration'))).toBe(false);
  expect(isConfidential(finding('violation'), verdict('harness bug'))).toBe(false);
  expect(isConfidential(finding('measurement'), verdict('suspected violation'))).toBe(true);
  expect(isConfidential(finding('measurement'), triage.parse({}))).toBe(false);
});

test('a timeline mixes the evidence with the faults around it, and leaves out unrelated ones', () => {
  const run = makeRun('measurement');
  expect(
    timeline(run, run.report.findings[0]!.examples[0]!)
      .split('\n')
      .map((l) => l.trim()),
  ).toEqual([
    '1.000 s  enqueue job-7 sent',
    '1.010 s  enqueue job-7 acknowledged',
    '1.500 s  worker-1 starts job-7 attempt 1',
    '1.500 s  worker-1 never finishes job-7 attempt 1',
    '2.000 s  [fault] kill on worker-1',
    '3.000 s  [fault] kill on worker-1 is over',
    '32.000 s  worker-2 starts job-7 attempt 1',
    '32.500 s  worker-2 completes job-7 attempt 1',
  ]);
});

test('a timeline leaves out workers that have no part in it, and shortens long series of faults', () => {
  const run = makeRun('measurement');
  const kills = Array.from({ length: 10 }, (_, i): [FaultEvent, HistoryEvent] => {
    const id = `more-${i}`;
    const targets = [i % 5 === 0 ? 'worker-3' : 'worker-2'];
    return [
      { id, type: 'kill', at: 0, durationMs: 1, targets },
      event('fault', 'ok', id, 10 + i, { action: 'apply' }),
    ];
  });
  const text = timeline(
    { ...run, faults: kills.map(([f]) => f), history: [...history, ...kills.map(([, e]) => e)] },
    run.report.findings[0]!.examples[0]!,
  );
  expect(text).not.toContain('worker-3');
  expect(
    text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.includes('fault')),
  ).toEqual([
    '11.000 s  [fault] kill on worker-2',
    '12.000 s  [fault] kill on worker-2',
    '13.000 s  [fault] 4 more lines about faults left out',
    '18.000 s  [fault] kill on worker-2',
    '19.000 s  [fault] kill on worker-2',
  ]);
});

test('killing a server is not the same as killing a worker', () => {
  const kill = (...targets: string[]): FaultEvent => ({
    id: '',
    type: 'kill',
    at: 0,
    durationMs: 1,
    targets,
  });
  expect(mixOf([kill('worker-1'), kill('worker-2')])).toBe('kill');
  expect(mixOf([kill('engine')])).toBe('kill (engine)');
  expect(mixOf([])).toBe('none');
});

test('agent runs get a table with what was paid twice, for each style', () => {
  const agents = (style: string, extraCharges: number): ReportRun => {
    const run = makeRun('measurement', {
      workload: { kind: 'agents', style },
    } as unknown as Partial<RunMeta>);
    const stats = { crashes: 40, extraCharges, extraCents: extraCharges * 1250 };
    const paid = { crashes: 40, repeatedCalls: 12, wastedMicroUsd: 1_500_000 };
    run.report.checks = [
      { property: 'charged_once', checked: 480, stats },
      { property: 'llm_calls_once', checked: 1440, stats: paid },
    ];
    return run;
  };
  const text = buildReport({
    ...input('measurement'),
    runs: [agents('naive', 10), agents('recommended', 0)],
  });
  expect(text).toContain('| naive | kill + pause | 480 | 40 | 12 (30.0) | $1.50 | 10 (25.0) | $125.00 |');
  expect(text).toContain('| recommended | kill + pause | 480 | 40 | 12 (30.0) | $1.50 | 0 (0.0) | $0.00 |');
});

test('there is no report without runs', () => {
  expect(() => buildReport({ ...input('measurement'), runs: [] })).toThrow('no usable runs');
});
