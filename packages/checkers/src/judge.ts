import type { HistoryEvent, LedgerRow } from '@faultline/protocol';
import { satisfies, valid } from 'semver';
import { defaultParams, type Anomaly, type CheckResult } from './check.ts';
import { checkers } from './checkers.ts';
import { indexRun } from './data.ts';
import { propertyNames, type Property } from './properties.ts';
import { whyNot, type Claim, type Guarantees, type RunContext } from './registry.ts';

export interface Finding {
  property: Property;
  category: string;
  /** A violation breaks a documented claim. Everything else is a measurement. */
  kind: 'violation' | 'measurement';
  severity: 'high' | 'medium' | 'low' | 'info';
  /** The broken claim, for a violation. */
  claim?: Pick<Claim, 'id' | 'quote' | 'url'>;
  /** For a measurement: the documentation that allows it, or why no claim covers it. */
  because?: string;
  count: number;
  ids: string[];
  /** A few anomalies in full. */
  examples: Anomaly[];
}

export interface Report {
  system: string;
  version: string;
  findings: Finding[];
  checks: Pick<CheckResult, 'property' | 'checked' | 'stats'>[];
  /** Reasons to doubt the judgement as a whole. */
  warnings: string[];
}

const severities: Record<Property, Finding['severity']> = {
  no_lost_work: 'high',
  at_most_n_runs: 'high',
  dedup_key_suppresses: 'high',
  concurrency_limit: 'medium',
  no_early_start: 'medium',
  retry_bound: 'low',
  workflow_completes: 'high',
  step_not_rerun: 'high',
  activity_runs: 'high',
  workflow_dedup: 'high',
  llm_calls_once: 'medium',
  charged_once: 'high',
};

const maxExamples = 5;

/** Anomalies that never prove a claim broken, and why. */
const inconclusive: Record<string, string> = {
  unfinished: 'the system had not finished when the run ended, which proves nothing either way',
  failed: 'the system itself reports these as failed, so they are not lost',
  'late-start': 'the worker had been cut off and may have received the step before the engine moved on',
};

/** These happen inside a step, so what the documentation says about steps covers them. */
const inside: Partial<Record<Property, Property>> = {
  llm_calls_once: 'activity_runs',
  charged_once: 'activity_runs',
};

export function check(
  history: readonly HistoryEvent[],
  ledger: readonly LedgerRow[],
  guarantees: Guarantees | undefined,
  context: RunContext,
): Report {
  const run = indexRun(history, ledger);
  const warnings: string[] = [];
  let claims = guarantees?.claims ?? [];
  if (!guarantees)
    warnings.push(`there is no guarantee file for ${context.system}, so nothing is a violation`);
  else if (valid(context.version) && !satisfies(context.version, guarantees.versions)) {
    warnings.push(
      `the guarantee file covers ${guarantees.versions}, not ${context.version}, so nothing is a violation`,
    );
    claims = [];
  }

  const findings: Finding[] = [];
  const checks: Report['checks'] = [];
  for (const property of propertyNames) {
    const own = claims.filter((c) => c.property === property);
    const applicable = own.filter((c) => !whyNot(c, context));
    const measured = checkers[property](run, defaultParams);
    checks.push({ property, checked: measured.checked, stats: measured.stats });

    const add = (kind: Finding['kind'], anomalies: Anomaly[], extra: Partial<Finding>) => {
      for (const category of new Set(anomalies.map((a) => a.category))) {
        const some = anomalies.filter((a) => a.category === category);
        findings.push({
          property,
          category,
          kind,
          severity: kind === 'violation' ? severities[property] : 'info',
          ...extra,
          count: some.length,
          ids: [...new Set(some.flatMap((a) => a.ids))],
          examples: some.slice(0, maxExamples),
        });
      }
    };

    const violated = new Set<string>();
    for (const c of applicable) {
      const params = Object.fromEntries(Object.entries(c.params).filter(([, v]) => v !== undefined));
      const { anomalies } = checkers[property](run, { ...defaultParams, ...params });
      const broken = anomalies.filter((a) => !(a.category in inconclusive));
      broken.forEach((a) => violated.add(a.ids.join()));
      add('violation', broken, { claim: { id: c.id, quote: c.quote, url: c.url } });
    }

    const rest = measured.anomalies.filter((a) => !violated.has(a.ids.join()));
    const about = inside[property] ?? property;
    const allowance = guarantees?.allowances.find((a) => a.property === about);
    const unbroken = own.map((c) => {
      const why = whyNot(c, context);
      return why ? `claim ${c.id} does not apply: ${why}` : `this does not break claim ${c.id}`;
    });
    const because = (category: string) =>
      inconclusive[category] ??
      (allowance
        ? `documented: "${allowance.quote}" (${allowance.url})`
        : (unbroken[0] ?? 'no claim in the guarantee file covers this'));
    for (const category of new Set(rest.map((a) => a.category))) {
      add(
        'measurement',
        rest.filter((a) => a.category === category),
        { because: because(category) },
      );
    }
  }
  return { system: context.system, version: context.version, findings, checks, warnings };
}
