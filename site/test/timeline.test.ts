import type { EffectRow, HistoryEvent } from '@faultline/protocol';
import { describe, expect, test } from 'vitest';
import { draw, type Palette, type Scene } from '../src/timeline/draw.ts';
import { belongsTo, buildTimeline, parseRun, type Timeline } from '../src/timeline/model.ts';
import {
  clamp,
  firstVisible,
  geometry,
  hitTest,
  layOut,
  ticks,
  timeLabel,
  zoom,
} from '../src/timeline/view.ts';

const s = 1_000_000;
const zero = 5000 * s;
const event = (
  op: HistoryEvent['op'],
  phase: HistoryEvent['phase'],
  id: string,
  at: number,
  data = {},
): HistoryEvent => ({ op, phase, id, node: 'control', wall: 0, mono: zero + at, data });
const effect = (id: string, worker: string, from: number, to: number | null, more = {}): EffectRow => ({
  type: 'effect',
  effect_id: `${id}@${from}`,
  job_or_step_id: id,
  kind: 'job',
  worker,
  started_at: 0,
  finished_at: null,
  attempt: 1,
  payload_hash: '',
  outcome: to === null ? null : 'ok',
  mono_start: zero + from,
  mono_end: to === null ? null : zero + to,
  data: null,
  ...more,
});
const fault = (id: string, type: string, node: string, from: number, to: number) =>
  (['apply', 'undo'] as const).flatMap((action) => {
    const [at, data] = [action === 'apply' ? from : to, { action, type, targets: [node] }];
    return [event('fault', 'invoke', id, at, data), event('fault', 'ok', id, at + s / 10, data)];
  });
const begin = event('marker', 'ok', 'workload', 0);

const history = [
  begin,
  event('enqueue', 'invoke', 'job-1', s),
  event('enqueue', 'ok', 'job-1', 1.2 * s),
  ...fault('fault-1', 'kill', 'worker-1', 2 * s, 4 * s),
  event('final', 'ok', 'job-1', 60 * s, { state: 'completed' }),
];
const effects = [
  effect('job-1', 'worker-1', 1.5 * s, null),
  effect('job-1', 'worker-2', 10 * s, 11 * s, { attempt: 2 }),
  effect('job-10', 'worker-2', 10.5 * s, 12 * s),
];

describe('the model', () => {
  const t = buildTimeline(history, effects);

  test('has a lane for requests and for every node that did or suffered something', () => {
    expect(t.lanes).toMatchObject([
      { name: 'requests', rows: 1 },
      { name: 'worker-1', rows: 1 },
      { name: 'worker-2', rows: 2 },
    ]);
    expect(t).toMatchObject({ end: 60 * s, events: history.length + effects.length });
  });

  test('ends an unfinished span when its worker was known to be dead', () => {
    const [open] = t.spans.filter((x) => x.open);
    expect(open).toMatchObject({
      id: 'job-1',
      from: 1.5 * s,
      to: 2.1 * s,
      label: 'job-1 attempt 1: never finished',
    });
  });

  test('stacks spans that overlap', () => {
    expect(t.spans.filter((x) => x.lane === 2).map((x) => [x.id, x.row])).toEqual([
      ['job-1', 0],
      ['job-10', 1],
    ]);
  });

  test('a fault lasts from its request to its undoing, or to the end', () => {
    expect(t.faults).toMatchObject([{ lane: 1, from: 2 * s, to: 4_100_000, type: 'kill' }]);
    const forever = buildTimeline(history.slice(0, 5), effects);
    expect(forever.faults).toMatchObject([{ from: 2 * s, to: forever.end }]);
  });

  test('an ID covers its own steps and nothing else', () => {
    const ids = new Set(['job-1']);
    expect(['job-1', 'job-1/3', 'job-10', 'job-10/1'].map((id) => belongsTo({ id }, ids))).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  test('tells a finding as a story, with the faults around it', () => {
    const evidence = [history[1]!, history[2]!, effects[0]!, effects[1]!, history.at(-1)!];
    const finding = {
      property: 'at_most_n_runs',
      category: 'duplicate',
      kind: 'measurement',
      because: 'documented',
      examples: [{ category: 'duplicate', ids: ['job-1'], summary: 'job-1 ran twice', evidence }],
    };
    const files = {
      history: history.map((e) => JSON.stringify(e)).join('\n'),
      ledger: effects.map((e) => JSON.stringify(e)).join('\n'),
      findings: JSON.stringify({ findings: [finding] }),
    };
    const [example] = parseRun(files).examples;
    expect(example).toMatchObject({ finding: 'at_most_n_runs/duplicate', from: s, to: 11 * s });
    expect(example!.story.map((x) => x.text)).toEqual([
      'enqueue job-1 sent',
      'enqueue job-1 acknowledged',
      'worker-1 starts job-1, attempt 1',
      'worker-1 never finishes job-1, attempt 1',
      'kill on worker-1',
      'kill on worker-1 is over',
      'worker-2 starts job-1, attempt 2',
      'worker-2 completes job-1, attempt 2',
      'the system reports job-1 as completed',
    ]);
  });
});

describe('the view', () => {
  test('stays inside the run', () => {
    expect(clamp({ from: -50 * s, to: -40 * s }, 60 * s)).toEqual({ from: -0.6 * s, to: 9.4 * s });
    const all = clamp({ from: 0, to: 1000 * s }, 60 * s);
    expect(all.to - all.from).toBeCloseTo(61.2 * s);
    expect(clamp({ from: 5, to: 6 }, 60 * s)).toEqual({ from: 5, to: 1005 });
  });

  test('zooms around a point that stays where it is', () => {
    const next = zoom({ from: 10 * s, to: 30 * s }, 0.5, 15 * s, 60 * s);
    expect(next).toEqual({ from: 12.5 * s, to: 22.5 * s });
  });

  test('has round ticks with just enough digits', () => {
    const marks = ticks({ from: 0, to: 60 * s }, 1000);
    expect(marks.slice(0, 3)).toEqual([0, 10 * s, 20 * s]);
    expect(timeLabel(marks[1]!, 10 * s)).toBe('10 s');
    expect(timeLabel(1.25 * s, 0.05 * s)).toBe('1.25 s');
  });

  test('finds what is under the pointer', () => {
    const t = buildTimeline(history, effects);
    const l = layOut(t);
    const view = { from: 0, to: 60 * s };
    // 600 px for 60 s, so 10 px for each second.
    const at = (seconds: number, lane: number, row = 0) =>
      hitTest(t, l, view, 600, seconds * 10, l.tops[lane]! + geometry.lanePad + row * 11 + 4);
    expect(at(10.6, 2)?.span?.id).toBe('job-1');
    expect(at(11.4, 2, 1)?.span?.id).toBe('job-10');
    expect(at(3.5, 1)?.fault?.id).toBe('fault-1');
    expect(at(40, 2)).toBeUndefined();
    expect(hitTest(t, l, view, 600, 100, 5)).toBeUndefined();
  });
});

/** As many events as a day-long run. */
function big(count: number): Timeline {
  const effects = Array.from({ length: count }, (_, i) =>
    effect(`job-${i}`, `worker-${i % 3}`, i * 1000, i * 1000 + 9000 + ((i * 7919) % 5000)),
  );
  return buildTimeline([begin], effects);
}

describe('100,000 events', () => {
  const t = big(100_000);
  const l = layOut(t);
  let calls = 0;
  const count = () => void calls++;
  const context = {
    ...{ fillRect: count, strokeRect: count, fillText: count, save: count, restore: count },
    ...{ beginPath: count, rect: count, clip: count, measureText: () => ({ width: 30 }) },
    ...{ fillStyle: '', strokeStyle: '', lineWidth: 1, globalAlpha: 1, font: '', textBaseline: 'middle' },
  } as unknown as Parameters<typeof draw>[0];
  const scene = (view: Scene['view'], highlight?: ReadonlySet<string>): Scene => ({
    ...{ timeline: t, layout: l, view, width: 1200, highlight, hovered: undefined, font: '' },
    palette: {} as Palette,
  });
  const drawn = (view: Scene['view'], highlight?: ReadonlySet<string>) => {
    calls = 0;
    draw(context, scene(view, highlight));
    return calls;
  };

  test('are all there, and never overlap within a row', () => {
    expect(t.spans).toHaveLength(100_000);
    for (const r of l.rows) {
      for (let i = r.begin + 1; i < r.end; i++) {
        if (t.spans[i]!.from < t.spans[i - 1]!.to) throw new Error(`row ${r.lane}/${r.row} overlaps at ${i}`);
      }
    }
  });

  test('cost no more to draw than the screen has room for', () => {
    const limit = l.rows.length * 1200 + 200;
    expect(drawn({ from: 0, to: t.end })).toBeLessThan(limit);
    expect(drawn({ from: 50 * s, to: 50.1 * s })).toBeLessThan(500);
  });

  test('keep a highlighted job visible, however far out the view is', () => {
    const outlined: number[] = [];
    const spy = { ...context, strokeRect: (x: number) => void outlined.push(x) };
    draw(spy, scene({ from: 0, to: t.end }, new Set(['job-50000'])));
    expect(outlined).toHaveLength(1);
  });

  test('are searched and not scanned', () => {
    const r = l.rows[0]!;
    const i = firstVisible(t.spans, r.begin, r.end, 50 * s);
    expect(t.spans[i]!.to).toBeGreaterThan(50 * s);
    expect(t.spans[i - 1]!.to).toBeLessThanOrEqual(50 * s);
  });
});
