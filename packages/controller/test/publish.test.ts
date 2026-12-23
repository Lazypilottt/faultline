import type { Finding } from '@faultline/checkers';
import { expect, test } from 'vitest';
import { runsToKeep, summarise } from '../src/publish.ts';
import { assess, buildReport, triage, type ReportInput, type ReportRun } from '../src/report.ts';

const finding = (property: Finding['property'], kind: Finding['kind'], evidence = 1): Finding =>
  ({
    ...{ property, kind, category: 'c', severity: 'high', count: 2, ids: ['job-1'] },
    examples: [
      { category: 'c', ids: ['job-1'], summary: `about ${property}`, evidence: Array(evidence).fill({}) },
    ],
  }) as unknown as Finding;

const makeRun = (runId: string, findings: Finding[], faults: unknown[] = []): ReportRun =>
  ({
    meta: {
      ...{ runId, options: { seed: 1, durationMs: 60_000 }, workload: { kind: 'jobs', options: [] } },
      ...{ capabilities: { version: '1.2.3', config: {} }, images: {}, nodes: [], host: { memoryMb: 1 } },
      faultline: { commit: 'c'.repeat(40) },
    },
    ...{ faults, history: [] },
    report: { findings, checks: [{ property: 'at_most_n_runs', checked: 100, stats: {} }] },
  }) as unknown as ReportRun;

const input = (runs: ReportRun[], findings: object = {}, more: object = {}): ReportInput => ({
  ...{ title: 'Demo', system: 'demo', dir: 'adapters/demo', runs, excluded: 0 },
  guarantees: {
    ...{ system: 'demo', versions: '*', allowances: [], recommendations: [], ambiguities: [] },
    claims: [
      {
        ...{ id: 'once', property: 'at_most_n_runs', quote: 'once', url: 'https://example.com' },
        ...{ retrieved: '2026-12-01', conditions: { withoutFaults: true }, params: {} },
      },
    ],
  },
  triage: triage.parse({ findings, ...more }),
});
const kill = { id: 'fault-1', type: 'kill', at: 1, durationMs: 1, targets: ['worker-1'] };
const state = (i: ReportInput) => assess(i).map((a) => a.state);

test('a claim only counts as held if some run was about it', () => {
  expect(state(input([makeRun('a', [], [kill])]))).toEqual(['measured']);
  expect(state(input([makeRun('a', [], [kill]), makeRun('b', [])]))).toEqual(['held']);
});

test('a violation nobody has explained is under disclosure, and says nothing else', () => {
  const runs = [makeRun('a', [finding('at_most_n_runs', 'violation')])];
  expect(assess(input(runs))).toMatchObject([{ state: 'disclosure', expected: 0 }]);
  const blamed = { 'at_most_n_runs/c': { class: 'misconfiguration', note: 'n' } };
  expect(assess(input(runs, blamed))).toMatchObject([{ state: 'explained', expected: 2 }]);
});

test('the shortest example of each finding is kept, and no run with a secret', () => {
  const runs = [
    makeRun('secret', [finding('no_lost_work', 'violation'), finding('retry_bound', 'measurement')]),
    makeRun('long', [finding('retry_bound', 'measurement', 9)]),
    makeRun('short', [finding('retry_bound', 'measurement', 3)]),
    makeRun('clean', []),
  ];
  expect(runsToKeep(input(runs)).map((r) => r.meta.runId)).toEqual(['short']);
  expect(runsToKeep(input([runs[0]!, runs[3]!])).map((r) => r.meta.runId)).toEqual(['clean']);
  const summary = JSON.stringify(summarise(input(runs), '2027-01-01'));
  expect(summary).not.toMatch(/secret|no_lost_work/);
});

test('a published report has no draft banner, and carries the response', () => {
  const report = buildReport(input([makeRun('a', [])], {}, { response: 'Fixed in 1.2.4.' }), {
    draft: false,
  });
  expect(report).toMatch(/^# Demo: report\n/);
  expect(report).toMatch(/Response from the maintainers\n\nFixed in 1.2.4./);
  expect(report).not.toMatch(/draft/i);
});
