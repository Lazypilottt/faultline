import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ciCluster, ciConfig, ciSummary, readCiConfig, type CiResult } from '../src/ci.ts';
import { repoRoot } from '../src/util.ts';

const minimal = {
  name: 'app',
  worker: { image: 'app' },
  producer: { image: 'app' },
  expect: { effects: { email: {} } },
};
const problem = (config: object) => {
  const parsed = ciConfig.safeParse({ ...minimal, ...config });
  return parsed.success ? undefined : parsed.error.issues[0]!.message;
};

describe('the config file', () => {
  test.each(['bullmq', 'temporal'])('the %s examples are valid', (name) => {
    for (const file of ['faultline.ci.yaml', 'faultline.broken.yaml']) {
      expect(() => readCiConfig(join(repoRoot, 'examples', name, file))).not.toThrow();
    }
  });

  test('has defaults for a short run', () => {
    expect(ciConfig.parse(minimal)).toMatchObject({
      faults: 'kill',
      duration: 60_000,
      worker: { replicas: 3 },
      producer: { port: 3000 },
      expect: { effects: { email: { atLeast: 1 } } },
    });
    expect(ciConfig.parse({ ...minimal, duration: '90s' }).duration).toBe(90_000);
  });

  test('explains what is wrong', () => {
    expect(problem({ duration: 'long' })).toMatch(/long/);
    expect(problem({ faults: 'explode' })).toMatch(/unknown fault "explode"/);
    expect(problem({ faults: 'kill,partition' })).toMatch(/partition is not possible in CI mode/);
    expect(problem({ services: { db: {} } })).toMatch(/either a template or an image/);
    expect(problem({ services: { db: { image: 'x', dependsOn: ['redis'] } } })).toMatch(/no service "redis"/);
    expect(problem({ expect: { effects: {} } })).toMatch(/at least one effect/);
    expect(problem({ expect: { effects: { email: { atLeast: 2, atMost: 1 } } } })).toMatch(/not be above/);
    expect(problem({ services: { 'worker-1': { image: 'x' } } })).toBeDefined();
  });
});

describe('the cluster', () => {
  const config = readCiConfig(join(repoRoot, 'examples/temporal/faultline.ci.yaml'));
  const { services } = ciCluster(config) as { services: Record<string, Record<string, unknown>> };

  test('has the team’s services and workers, and what Faultline adds', () => {
    expect(Object.keys(services).sort()).toEqual(
      ['control', 'db', 'producer', 'recorder', 'temporal', 'worker-1', 'worker-2', 'worker-3'].sort(),
    );
  });

  test('only workers and services can be hit by faults', () => {
    const role = (name: string) => (services[name]!.labels as Record<string, string>)['faultline.role'];
    expect(['db', 'temporal', 'worker-1', 'producer'].map(role)).toEqual([
      'db',
      'server',
      'worker',
      'helper',
    ]);
  });

  test('waits for health checks where there are any, and keeps their dollar signs', () => {
    expect(services['worker-1']!.depends_on).toEqual({
      db: { condition: 'service_healthy' },
      temporal: { condition: 'service_healthy' },
      recorder: { condition: 'service_healthy' },
    });
    expect(JSON.stringify(services.temporal!.healthcheck)).toContain('$$(hostname)');
  });
});

test('the summary says what broke and how', () => {
  const summary = ciSummary({
    ok: false,
    report: {
      accepted: 300,
      unconfirmed: 1,
      refused: 2,
      results: [
        { expected: 'every accepted job ends as completed', ok: true, broken: 0, examples: [] },
        { expected: 'no job makes "email" more than once', ok: false, broken: 7, examples: ['job-1 did'] },
      ],
      notes: [],
    },
    problems: [],
    faults: [{ id: 'fault-1', type: 'kill', at: 1, durationMs: 1, targets: ['worker-1'] }],
    config: ciConfig.parse(minimal),
    result: { dir: '/runs/ci-1' },
  } as unknown as CiResult);
  expect(summary).toBe(`## Faultline: app FAILED

300 jobs accepted in 60 s under 1 × kill (seed 1). 1 request got no clear answer. 2 requests were refused.

- ✅ every accepted job ends as completed
- ❌ no job makes "email" more than once: broken by 7 jobs
  - job-1 did
  - and 6 more

Everything that happened is in \`/runs/ci-1\`.`);
});
