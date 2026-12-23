import type { FaultBand, Lane, Span, Timeline } from './model.ts';

export const geometry = { axis: 28, lanePad: 9, gutter: 104, minLane: 26 };

/** How high a mark is, and the space below it. */
export const rowSize = (lane: Lane) => (lane.small ? { mark: 3, gap: 1 } : { mark: 9, gap: 2 });

export interface View {
  /** The visible stretch of time, in µs. */
  from: number;
  to: number;
}

export interface Layout {
  tops: number[];
  heights: number[];
  height: number;
  /** For each lane and row: where its spans begin and end in `spans`. */
  rows: { lane: number; row: number; begin: number; end: number; top: number; mark: number }[];
}

export function layOut(t: Timeline): Layout {
  const { axis, lanePad, minLane } = geometry;
  const heights = t.lanes.map((lane) => {
    const { mark, gap } = rowSize(lane);
    return Math.max(minLane, lane.rows * (mark + gap) - gap + 2 * lanePad);
  });
  const tops: number[] = [];
  let y = axis;
  for (const h of heights) {
    tops.push(y);
    y += h;
  }
  const rows: Layout['rows'] = [];
  t.spans.forEach((s, i) => {
    const current = rows.at(-1);
    if (current?.lane === s.lane && current.row === s.row) current.end = i + 1;
    else {
      const { mark, gap } = rowSize(t.lanes[s.lane]!);
      const top = tops[s.lane]! + lanePad + s.row * (mark + gap);
      rows.push({ lane: s.lane, row: s.row, begin: i, end: i + 1, top, mark });
    }
  });
  return { tops, heights, height: y, rows };
}

/** The first span in this row that ends after `time`. Rows are sorted and never overlap. */
export function firstVisible(spans: readonly Span[], begin: number, end: number, time: number): number {
  let [low, high] = [begin, end];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (spans[middle]!.to <= time) low = middle + 1;
    else high = middle;
  }
  return low;
}

const minSpan = 1000;

/** Keep the view inside the run, and never closer than a millisecond. */
export function clamp(view: View, end: number): View {
  const size = Math.min(Math.max(view.to - view.from, minSpan), end * 1.02);
  const from = Math.min(Math.max(view.from, -0.01 * end), end * 1.01 - size);
  return { from, to: from + size };
}

export function zoom(view: View, factor: number, around: number, end: number): View {
  return clamp(
    { from: around - (around - view.from) * factor, to: around + (view.to - around) * factor },
    end,
  );
}

/** Round steps for the axis, at least `gapPx` apart. */
export function ticks(view: View, width: number, gapPx = 90): number[] {
  const rough = ((view.to - view.from) * gapPx) / width;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= rough)!;
  const first = Math.ceil(view.from / step);
  return Array.from({ length: Math.floor(view.to / step) - first + 1 }, (_, i) => (first + i) * step);
}

export function timeLabel(us: number, step: number): string {
  const digits = Math.min(6, Math.max(0, Math.ceil(6 - Math.log10(step))));
  return `${(us / 1e6).toFixed(digits)} s`;
}

export type Hit = { span: Span; fault?: undefined } | { fault: FaultBand; span?: undefined };

/** What is under the pointer. Small marks can be hit from a few pixels away. */
export function hitTest(
  t: Timeline,
  l: Layout,
  view: View,
  width: number,
  x: number,
  y: number,
): Hit | undefined {
  const perPx = (view.to - view.from) / width;
  const time = view.from + x * perPx;
  const lane = l.tops.findIndex((top, i) => y >= top && y < top + l.heights[i]!);
  if (lane === -1) return undefined;
  const reach = 5 * perPx;
  let best: { span: Span; distance: number } | undefined;
  for (const r of l.rows) {
    if (r.lane !== lane) continue;
    const away = Math.max(0, r.top - y, y - r.top - r.mark);
    if (away > 4) continue;
    for (let i = firstVisible(t.spans, r.begin, r.end, time - reach); i < r.end; i++) {
      const span = t.spans[i]!;
      if (span.from > time + reach) break;
      const distance = away + Math.max(0, span.from - time, time - span.to) / perPx;
      if (!best || distance < best.distance) best = { span, distance };
    }
  }
  if (best) return { span: best.span };
  const fault = t.faults.find((f) => f.lane === lane && f.from - reach <= time && time <= f.to + reach);
  return fault && { fault };
}
