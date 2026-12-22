import type { FaultEvent } from '@faultline/protocol';
import * as fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import type { Node } from '../src/cluster.ts';
import { generateSchedule, parseFaults } from '../src/nemesis/schedule.ts';

const nodes: Node[] = [
  { name: 'control', role: 'control' },
  { name: 'db', role: 'db' },
  { name: 'server', role: 'server' },
  { name: 'witness', role: 'witness' },
  { name: 'worker-1', role: 'worker' },
  { name: 'worker-2', role: 'worker' },
  { name: 'worker-3', role: 'worker' },
];
const faults = parseFaults('kill,kill:server,pause,partition,restart-db');
const options = fc.record({
  seed: fc.nat(),
  durationMs: fc.integer({ min: 30_000, max: 600_000 }),
  intensity: fc.integer({ min: 1, max: 40 }),
});
const make = (o: { seed: number; durationMs: number; intensity: number }) =>
  generateSchedule({ ...o, faults, nodes });

describe('generateSchedule', () => {
  test('the same options give the same schedule, and another seed a different one', async () => {
    await fc.assert(
      fc.property(options, (o) => {
        expect(make(o)).toEqual(make(o));
      }),
    );
    const o = { durationMs: 300_000, intensity: 10 };
    expect(make({ ...o, seed: 1 })).not.toEqual(make({ ...o, seed: 2 }));
  });

  test('it never targets the witness or the control node, and always ends in time', async () => {
    await fc.assert(
      fc.property(options, (o) => {
        for (const e of make(o)) {
          expect(e.targets).not.toContain('witness');
          expect(e.targets).not.toContain('control');
          expect(e.at + e.durationMs).toBeLessThanOrEqual(o.durationMs);
        }
      }),
    );
  });

  test('faults on one node never overlap, and partitions never overlap a database restart', async () => {
    const overlap = (a: FaultEvent, b: FaultEvent) =>
      a.at < b.at + b.durationMs && b.at < a.at + a.durationMs;
    await fc.assert(
      fc.property(options, (o) => {
        const events = make(o);
        for (const [i, a] of events.entries()) {
          for (const b of events.slice(i + 1)) {
            if (!overlap(a, b)) continue;
            expect(a.targets.filter((t) => b.targets.includes(t))).toEqual([]);
            expect([a.type, b.type].sort()).not.toEqual(['partition', 'restart-db']);
          }
        }
      }),
    );
  });

  test('a partition always leaves at least one worker connected', async () => {
    await fc.assert(
      fc.property(options, (o) => {
        for (const e of make(o)) if (e.type === 'partition') expect(e.targets.length).toBeLessThan(3);
      }),
    );
  });

  test('a cluster without the targeted role is an error', () => {
    const few = nodes.filter((n) => n.role !== 'server');
    expect(() => generateSchedule({ seed: 1, durationMs: 60_000, intensity: 5, faults, nodes: few })).toThrow(
      'no "server" node',
    );
  });
});

describe('parseFaults', () => {
  test('reads type, role and length', () => {
    expect(parseFaults('kill:db, pause@35s-45s,partition@500ms')).toEqual([
      { type: 'kill', role: 'db', minMs: 1000, maxMs: 5000 },
      { type: 'pause', role: 'worker', minMs: 35_000, maxMs: 45_000 },
      { type: 'partition', role: 'worker', minMs: 500, maxMs: 500 },
    ]);
    expect(parseFaults('none')).toEqual([]);
  });

  test.each(['explode', 'kill:witness', 'kill:control', 'partition:db', 'pause@9s-1s', 'kill@soon'])(
    'rejects %s',
    (text) => {
      expect(() => parseFaults(text)).toThrow();
    },
  );
});
