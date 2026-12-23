import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  assess,
  buildReport,
  findingGroups,
  isConfidential,
  loadReportInput,
  mixOf,
  type Assessment,
  type ReportInput,
  type ReportRun,
} from './report.ts';
import { runsDir } from './run.ts';

/** `reports/<system>/summary.json`. Its presence is what puts a system on the public site. */
export interface Summary {
  system: string;
  title: string;
  version: string;
  published: string;
  runs: number;
  minutes: number;
  results: Assessment[];
  /** The runs whose full history is published. */
  histories: { id: string; seed: number; workload: string; faults: string; findings: string[] }[];
}

/** For each finding, the run with the shortest example, which is the one that the report shows. */
export function runsToKeep(input: ReportInput): ReportRun[] {
  const open = input.runs.filter((r) => !r.report.findings.some((f) => isConfidential(f, input.triage)));
  const kept = new Set<ReportRun>();
  for (const found of findingGroups(open).values()) {
    const [best] = found
      .flatMap(({ run, finding }) => finding.examples.map((e) => ({ run, size: e.evidence.length })))
      .sort((a, b) => a.size - b.size);
    if (best) kept.add(best.run);
  }
  if (kept.size === 0 && open[0]) kept.add(open[0]);
  return [...kept];
}

export function summarise(input: ReportInput, published: string): Summary {
  return {
    system: input.system,
    title: input.title,
    version: [...new Set(input.runs.map((r) => r.meta.capabilities.version))].join(', '),
    published,
    runs: input.runs.length,
    minutes: Math.round(input.runs.reduce((ms, r) => ms + r.meta.options.durationMs, 0) / 60_000),
    results: assess(input),
    histories: runsToKeep(input).map(({ meta, faults, report }) => ({
      id: meta.runId,
      seed: meta.options.seed,
      workload: meta.workload.kind + (meta.workload.style ? `, ${meta.workload.style}` : ''),
      faults: mixOf(faults),
      findings: [...new Set(report.findings.map((f) => `${f.property}/${f.category}`))],
    })),
  };
}

export interface Published {
  dir: string;
  summary: Summary;
}

/** Write a system's report, summary and selected histories, ready to be committed. */
export function publish(system: string, out: string): Published {
  const input = loadReportInput(system);
  const open = [...findingGroups(input.runs).keys()].filter((key) => !input.triage.findings[key]);
  if (open.length > 0) throw new Error(`not triaged yet: ${open.join(', ')}`);
  const report = buildReport(input, { draft: false });
  const summary = summarise(input, new Date().toISOString().slice(0, 10));

  const dir = join(out, input.system);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.md'), report);
  writeFileSync(join(dir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  for (const { id } of summary.histories) {
    const target = join(dir, 'runs', id);
    mkdirSync(target, { recursive: true });
    for (const name of ['meta.json', 'faults.jsonl', 'findings.json']) {
      copyFileSync(join(runsDir, id, name), join(target, name));
    }
    for (const name of ['history.jsonl', 'ledger.jsonl']) {
      writeFileSync(
        join(target, `${name}.gz`),
        gzipSync(readFileSync(join(runsDir, id, name)), { level: 9 }),
      );
    }
  }
  return { dir, summary };
}
