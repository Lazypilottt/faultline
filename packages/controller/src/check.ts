import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { check, guarantees, type Guarantees, type Report } from '@faultline/checkers';
import { faultEvent, historyEvent, ledgerRow, parseJsonl } from '@faultline/protocol';
import { parse } from 'yaml';
import { z } from 'zod';
import { findAdapter } from './adapters.ts';
import { overloadWarnings } from './pressure.ts';
import { runsDir, type RunMeta, type RunResult } from './run.ts';
import { repoRoot } from './util.ts';

export function readGuarantees(path: string): Guarantees {
  const parsed = guarantees.safeParse(parse(readFileSync(path, 'utf8')));
  if (!parsed.success) throw new Error(`${path}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export function guaranteesFor(system: string): Guarantees | undefined {
  // The positive controls share one file.
  const name = findAdapter(system).control ? 'controls' : system;
  const path = join(repoRoot, 'guarantees', `${name}.yaml`);
  return existsSync(path) ? readGuarantees(path) : undefined;
}

export interface SavedRun extends RunResult {
  faults: z.infer<typeof faultEvent>[];
}

/** Load a run by ID or by folder. */
export function loadRun(idOrDir: string): SavedRun {
  const dir = [join(runsDir, idOrDir), resolve(idOrDir)].find((d) => existsSync(join(d, 'meta.json')));
  if (!dir) throw new Error(`no finished run at "${idOrDir}"`);
  const read = <T>(name: string, schema: z.ZodType<T>) => {
    try {
      return parseJsonl(readFileSync(join(dir, name), 'utf8'), schema);
    } catch (error) {
      throw new Error(`${join(dir, name)}: ${(error as Error).message}`, { cause: error });
    }
  };
  return {
    dir,
    meta: JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as RunMeta,
    history: read('history.jsonl', historyEvent),
    ledger: read('ledger.jsonl', ledgerRow),
    faults: read('faults.jsonl', faultEvent),
  };
}

/** Run every checker on a saved run and write `findings.json` next to it. */
export function checkRun(run: SavedRun): Report {
  const { meta } = run;
  const report = check(run.history, run.ledger, guaranteesFor(meta.system), {
    system: meta.system,
    version: meta.capabilities.version,
    workload: meta.workload.kind,
    options: meta.workload.options,
    faults: run.faults,
  });
  report.warnings.push(
    ...meta.problems.map((p) => `harness problem: ${p}`),
    ...overloadWarnings(meta.pressure),
  );
  writeFileSync(join(run.dir, 'findings.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

export function describeReport(report: Report): string {
  const lines: string[] = [];
  for (const w of report.warnings) lines.push(`warning: ${w}`);
  for (const f of report.findings) {
    const label = f.kind === 'violation' ? `VIOLATION (${f.severity})` : 'measurement';
    lines.push(`${label}: ${f.property}/${f.category}, ${f.count} found`);
    if (f.claim) lines.push(`  claim ${f.claim.id}: "${f.claim.quote}"`);
    if (f.because) lines.push(`  ${f.because}`);
    for (const e of f.examples.slice(0, 2)) lines.push(`  e.g. ${e.summary}`);
  }
  if (report.findings.length === 0) lines.push('no findings');
  lines.push(
    ...report.checks
      .filter((c) => c.checked > 0)
      .map((c) => `checked ${c.property}: ${c.checked} items, ${JSON.stringify(c.stats)}`),
  );
  return lines.join('\n');
}
