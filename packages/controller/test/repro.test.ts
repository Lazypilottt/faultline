import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Finding, Report } from '@faultline/checkers';
import { expect, test } from 'vitest';
import { loadReproducer, pickFinding } from '../src/repro.ts';

const finding = (property: Finding['property'], kind: Finding['kind']): Finding => ({
  property,
  category: 'x',
  kind,
  severity: 'info',
  count: 1,
  ids: [],
  examples: [],
});
const report = (...findings: Finding[]): Report => ({
  system: 'demo',
  version: '1.0.0',
  findings,
  checks: [],
  warnings: [],
});

test('a violation is chased before a measurement, unless another finding is named', () => {
  const both = report(finding('at_most_n_runs', 'measurement'), finding('no_lost_work', 'violation'));
  expect(pickFinding(both).property).toBe('no_lost_work');
  expect(pickFinding(both, 'at_most_n_runs/x').property).toBe('at_most_n_runs');
  expect(() => pickFinding(both, 'retry_bound/x')).toThrow('at_most_n_runs/x, no_lost_work/x');
  expect(() => pickFinding(report())).toThrow('no findings');
});

test('reads a reproducer file and rejects one with a broken schedule', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'faultline-')), 'r.json');
  const fault = { id: 'fault-1', type: 'kill', at: 5, durationMs: 1, targets: ['worker-1'] };
  const file = {
    finding: 'a/b',
    system: 'demo',
    version: '1',
    options: { system: 'demo' },
    schedule: [fault],
  };
  writeFileSync(path, JSON.stringify(file));
  expect(loadReproducer(path).schedule).toEqual([fault]);
  writeFileSync(path, JSON.stringify({ ...file, schedule: [{ ...fault, type: 'rm-rf' }] }));
  expect(() => loadReproducer(path)).toThrow('schedule');
});
