import { describe, expect, test } from 'vitest';
import { check, guarantees, type Guarantees, type RunContext } from '../src/index.ts';
import { completed, correctRun, effect, ledgerOf } from './synthetic.ts';

const context: RunContext = {
  system: 'demo',
  version: '1.2.0',
  workload: 'jobs',
  options: ['retries'],
  faults: [{ id: 'f', type: 'kill', at: 0, durationMs: 1, targets: ['worker-1'] }],
};
const source = { quote: 'Each job runs once.', url: 'https://example.com/docs', retrieved: '2026-01-01' };
const file = (more: object = {}, claimMore: object = {}): Guarantees =>
  guarantees.parse({
    system: 'demo',
    versions: '^1.0.0',
    claims: [{ id: 'once', property: 'at_most_n_runs', ...source, ...claimMore }],
    ...more,
  });

/** A run in which exactly one job completes twice. */
function twice() {
  const s = correctRun(3, 10);
  const id = [...s.jobs.keys()].find((k) => completed(s, k).length > 0)!;
  s.effects.push(effect(id, 1, 9e9, 9e9 + 1));
  return { s, id };
}
const judge = (g: Guarantees | undefined, c = context) => {
  const { s, id } = twice();
  return { ...check(s.history, ledgerOf(s), g, c), id };
};

describe('an anomaly is a violation only if it breaks a claim that applies', () => {
  test('it breaks one', () => {
    const { findings, id } = judge(file());
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      kind: 'violation',
      severity: 'high',
      claim: { id: 'once' },
      ids: [id],
    });
  });

  const lenient: [string, Guarantees | undefined, RunContext, string][] = [
    ['there is no guarantee file', undefined, context, 'no claim'],
    ['no claim covers the property', file({ claims: [] }), context, 'no claim'],
    ['the claim allows it', file({}, { params: { n: 2 } }), context, 'no claim'],
    [
      'the claim excludes the fault',
      file({}, { conditions: { notUnder: ['kill'] } }),
      context,
      'does not cover kill',
    ],
    [
      'the claim is about an unused option',
      file({}, { conditions: { options: ['dedup'] } }),
      context,
      'did not use dedup',
    ],
    [
      'the claim is about workflows',
      file({}, { conditions: { workload: 'workflows' } }),
      context,
      'about workflows',
    ],
    ['the version is out of range', file(), { ...context, version: '2.0.0' }, 'no claim'],
    [
      'the docs allow it',
      file({
        claims: [],
        allowances: [{ property: 'at_most_n_runs', ...source, quote: 'Jobs may repeat.' }],
      }),
      context,
      'Jobs may repeat.',
    ],
  ];
  test.each(lenient)('not when %s', (_, g, c, because) => {
    const { findings, id } = judge(g, c);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: 'measurement', severity: 'info', ids: [id] });
    if (g?.claims[0]?.params.n !== 2) expect(findings[0]!.because).toContain(because);
  });

  test('a version out of range is also a warning', () => {
    expect(judge(file(), { ...context, version: '2.0.0' }).warnings[0]).toContain('not 2.0.0');
  });
});

describe('guarantee files', () => {
  test.each([
    ['a claim without a quote', { claims: [{ id: 'a', property: 'at_most_n_runs', ...source, quote: '' }] }],
    [
      'a claim without a proper URL',
      { claims: [{ id: 'a', property: 'at_most_n_runs', ...source, url: 'docs' }] },
    ],
    ['an unknown property', { claims: [{ id: 'a', property: 'is_nice', ...source }] }],
    [
      'two claims with one id',
      { claims: [1, 2].map(() => ({ id: 'a', property: 'at_most_n_runs', ...source })) },
    ],
    ['an unknown field', { claims: [], opinions: [] }],
  ])('reject %s', (_, more) => {
    expect(guarantees.safeParse({ system: 'demo', versions: '*', ...more }).success).toBe(false);
  });
});
