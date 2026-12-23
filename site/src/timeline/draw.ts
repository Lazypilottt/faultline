import { belongsTo, laneLabel, type Span, type Timeline, type Tone } from './model.ts';
import { firstVisible, geometry, ticks, timeLabel, type Layout, type View } from './view.ts';

export type Palette = Record<
  Tone | 'surface' | 'ink' | 'muted' | 'grid' | 'rule' | 'fault' | 'faultInk' | 'band',
  string
>;

export interface Scene {
  timeline: Timeline;
  layout: Layout;
  view: View;
  /** Width of the plot, without the lane names. */
  width: number;
  highlight: ReadonlySet<string> | undefined;
  hovered: Span | undefined;
  palette: Palette;
  font: string;
}

type Context = Pick<
  CanvasRenderingContext2D,
  'fillRect' | 'fillText' | 'strokeRect' | 'measureText' | 'save' | 'restore' | 'beginPath' | 'rect' | 'clip'
> & {
  fillStyle: string | CanvasGradient | CanvasPattern;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  globalAlpha: number;
  font: string;
  textBaseline: CanvasTextBaseline;
};

/**
 * Draws only what is visible. Spans that would land on the same pixel are drawn
 * once, so the work per frame depends on the screen and not on the run.
 */
export function draw(c: Context, scene: Scene): void {
  const { timeline: t, layout: l, view, width, highlight, hovered, palette: p, font } = scene;
  const { axis, gutter } = geometry;
  const scale = width / (view.to - view.from);
  const x = (time: number) => gutter + (time - view.from) * scale;
  const right = gutter + width;

  c.globalAlpha = 1;
  c.fillStyle = p.surface;
  c.fillRect(0, 0, right, l.height);
  c.font = font;
  c.textBaseline = 'middle';

  const marks = ticks(view, width);
  const step = (marks[1] ?? 1) - (marks[0] ?? 0);
  for (const time of marks) {
    c.fillStyle = p.grid;
    c.fillRect(Math.round(x(time)), axis, 1, l.height - axis);
    const label = timeLabel(time, step);
    const wide = c.measureText(label).width;
    const left = Math.min(Math.max(x(time) - wide / 2, gutter), right - wide);
    c.fillStyle = p.muted;
    c.fillText(label, left, axis / 2);
  }

  c.save();
  c.beginPath();
  c.rect(gutter, axis, width, l.height - axis);
  c.clip();
  for (const f of t.faults) {
    if (f.to < view.from || f.from > view.to) continue;
    const [from, to] = [x(f.from), x(f.to)];
    const [top, height] = [l.tops[f.lane]!, l.heights[f.lane]!];
    c.fillStyle = p.band;
    c.fillRect(from, top + 1, Math.max(1, to - from), height - 2);
    c.fillStyle = p.fault;
    c.fillRect(from, top + 1, 2, height - 2);
  }

  for (const r of l.rows) {
    const { top, mark: size } = r;
    let covered = -Infinity;
    for (let i = firstVisible(t.spans, r.begin, r.end, view.from); i < r.end; i++) {
      const s = t.spans[i]!;
      if (s.from > view.to) break;
      const chosen = highlight === undefined || belongsTo(s, highlight);
      const from = x(s.from);
      // A gap of a pixel separates neighbours, unless the mark is too small to lose one.
      const wide = Math.max(1.5, x(s.to) - from - (x(s.to) - from > 4 ? 1 : 0));
      if (!chosen || highlight === undefined) {
        if (from + wide <= covered + 0.5) {
          // Too small to see next to the last one. Jump to the first span beyond that pixel.
          const next = firstVisible(t.spans, i + 1, r.end, view.from + (covered + 0.5 - gutter) / scale);
          i = highlight === undefined ? next - 1 : i;
          continue;
        }
        covered = from + wide;
      }
      c.globalAlpha = chosen ? 1 : 0.18;
      c.fillStyle = p[s.tone];
      if (s.open) {
        c.globalAlpha *= 0.35;
        c.fillRect(from, top, wide, size);
        c.globalAlpha = chosen ? 1 : 0.18;
        c.strokeStyle = p[s.tone];
        c.lineWidth = 1;
        if (wide > 3) c.strokeRect(from + 0.5, top + 0.5, wide - 1, size - 1);
      } else c.fillRect(from, top, wide, size);
      if (s === hovered || (chosen && highlight !== undefined)) {
        c.globalAlpha = 1;
        c.strokeStyle = p.ink;
        c.lineWidth = 1.5;
        c.strokeRect(from - 1.5, top - 1.5, wide + 3, size + 3);
      }
    }
  }
  c.globalAlpha = 1;

  // On top of the spans, but small, and only where there is room.
  let freeAt = new Map<number, number>();
  for (const f of t.faults) {
    if (f.to < view.from || f.from > view.to) continue;
    const from = Math.max(x(f.from), gutter) + 5;
    const wide = c.measureText(f.type).width;
    if (from < (freeAt.get(f.lane) ?? 0) || Math.min(x(f.to), right) - from < wide) continue;
    freeAt = freeAt.set(f.lane, from + wide + 6);
    const top = l.tops[f.lane]! + l.heights[f.lane]! - 13;
    c.fillStyle = p.surface;
    c.globalAlpha = 0.85;
    c.fillRect(from - 2, top, wide + 4, 12);
    c.globalAlpha = 1;
    c.fillStyle = p.faultInk;
    c.fillText(f.type, from, top + 6.5);
  }
  c.restore();

  t.lanes.forEach((lane, i) => {
    c.fillStyle = p.rule;
    c.fillRect(0, l.tops[i]!, right, 1);
    c.fillStyle = p.ink;
    c.fillText(laneLabel(lane.name), 0, l.tops[i]! + l.heights[i]! / 2);
  });
  c.fillStyle = p.rule;
  c.fillRect(0, l.height - 1, right, 1);
}
