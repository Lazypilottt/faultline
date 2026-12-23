import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { Loaded, useLoaded } from './App.tsx';
import { readDropped } from './data.ts';
import { draw, type Palette } from './timeline/draw.ts';
import {
  belongsTo,
  laneLabel,
  parseRun,
  type Example,
  type RunFiles,
  type Timeline,
} from './timeline/model.ts';
import { clamp, geometry, hitTest, layOut, zoom, type Hit, type View } from './timeline/view.ts';

const seconds = (us: number, digits = 3) => `${(us / 1e6).toFixed(digits)} s`;
const span = (us: number) => (us < 1e6 ? `${(us / 1000).toFixed(1)} ms` : seconds(us, 2));

/** The stretch around one example, with room to see what led to it. */
function around(example: Example, end: number): View {
  const { from, to } = example;
  const room = Math.max(500_000, (to - from) * 0.15);
  return clamp({ from: from - room, to: to + room }, end);
}

function usePalette(): Palette {
  const read = (): Palette => {
    const style = getComputedStyle(document.documentElement);
    const get = (name: string) => style.getPropertyValue(`--${name}`).trim();
    return {
      surface: get('surface'),
      ink: get('ink'),
      muted: get('muted'),
      grid: get('grid'),
      rule: get('rule'),
      done: get('series-1'),
      failed: get('series-2'),
      charge: get('series-3'),
      request: get('muted'),
      fault: get('fault'),
      faultInk: get('fault-ink'),
      band: get('fault-band'),
    };
  };
  const [palette, setPalette] = useState(read);
  useEffect(() => {
    const dark = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => setPalette(read());
    dark.addEventListener('change', update);
    return () => dark.removeEventListener('change', update);
  }, []);
  return palette;
}

function Chart({
  timeline,
  view,
  setView,
  highlight,
}: {
  timeline: Timeline;
  view: View;
  setView: (change: (view: View) => View) => void;
  highlight: ReadonlySet<string> | undefined;
}) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [full, setFull] = useState(1000);
  const [hover, setHover] = useState<{ hit: Hit; x: number; y: number }>();
  const drag = useRef<{ x: number; view: View }>(undefined);
  const layout = useMemo(() => layOut(timeline), [timeline]);
  const palette = usePalette();
  const width = Math.max(200, full - geometry.gutter);

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setFull(Math.floor(entry!.contentRect.width)));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);

  const hovered = hover?.hit.span;
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const element = canvas.current!;
      const ratio = window.devicePixelRatio;
      const [w, h] = [Math.round((geometry.gutter + width) * ratio), Math.round(layout.height * ratio)];
      if (element.width !== w || element.height !== h) {
        element.width = w;
        element.height = h;
      }
      const context = element.getContext('2d')!;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      const font = `12px ${getComputedStyle(document.body).fontFamily}`;
      draw(context, { timeline, layout, view, width, highlight, hovered, palette, font });
    });
    return () => cancelAnimationFrame(frame);
  }, [timeline, layout, view, width, highlight, hovered, palette]);

  // React listens to wheel events passively, so it could not stop the page from scrolling.
  useEffect(() => {
    const element = canvas.current!;
    const onWheel = (event: WheelEvent) => {
      const sideways = Math.abs(event.deltaX) > Math.abs(event.deltaY);
      if (!sideways && !event.ctrlKey && !event.metaKey && !event.shiftKey) return;
      event.preventDefault();
      setHover(undefined);
      const share = Math.max(0, event.offsetX - geometry.gutter) / width;
      setView((v) => {
        const size = v.to - v.from;
        if (event.ctrlKey || event.metaKey)
          return zoom(v, Math.exp(event.deltaY * 0.004), v.from + share * size, timeline.end);
        const by = ((event.deltaX || event.deltaY) / width) * size;
        return clamp({ from: v.from + by, to: v.to + by }, timeline.end);
      });
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [timeline, width, setView]);

  const move = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const { offsetX, offsetY } = event.nativeEvent;
    const start = drag.current;
    if (start) {
      const by = ((start.x - event.clientX) / width) * (start.view.to - start.view.from);
      setView(() => clamp({ from: start.view.from + by, to: start.view.to + by }, timeline.end));
      return;
    }
    const x = offsetX - geometry.gutter;
    const hit = x < 0 ? undefined : hitTest(timeline, layout, view, width, x, offsetY);
    setHover(hit && { hit, x: offsetX, y: offsetY });
  };
  const keys = (event: React.KeyboardEvent) => {
    const step = (view.to - view.from) * 0.2;
    const middle = (view.from + view.to) / 2;
    const changes: Record<string, () => View> = {
      ArrowLeft: () => clamp({ from: view.from - step, to: view.to - step }, timeline.end),
      ArrowRight: () => clamp({ from: view.from + step, to: view.to + step }, timeline.end),
      '+': () => zoom(view, 0.6, middle, timeline.end),
      '=': () => zoom(view, 0.6, middle, timeline.end),
      '-': () => zoom(view, 1 / 0.6, middle, timeline.end),
      '0': () => clamp({ from: 0, to: timeline.end }, timeline.end),
    };
    const change = changes[event.key];
    if (!change) return;
    event.preventDefault();
    setView(change);
  };

  return (
    <div className="chart" ref={box}>
      <canvas
        ref={canvas}
        style={{ width: geometry.gutter + width, height: layout.height }}
        tabIndex={0}
        role="img"
        aria-label="Timeline of the run. Arrow keys move, plus and minus zoom, zero shows everything."
        onPointerDown={(e) => {
          drag.current = { x: e.clientX, view };
          e.currentTarget.setPointerCapture(e.pointerId);
          setHover(undefined);
        }}
        onPointerMove={move}
        onPointerUp={() => (drag.current = undefined)}
        onPointerCancel={() => (drag.current = undefined)}
        onPointerLeave={() => setHover(undefined)}
        onKeyDown={keys}
      />
      {hover && <Tooltip {...hover} right={hover.x > full - 260} lane={timeline.lanes} />}
    </div>
  );
}

function Tooltip({
  hit,
  x,
  y,
  right,
  lane,
}: {
  hit: Hit;
  x: number;
  y: number;
  right: boolean;
  lane: Timeline['lanes'];
}) {
  const mark = hit.span ?? hit.fault;
  return (
    <div
      className="tooltip"
      style={{ top: y + 14, ...(right ? { right: `calc(100% - ${x - 8}px)` } : { left: x + 14 }) }}
    >
      <strong>{hit.span ? hit.span.label : `${hit.fault.type} (${hit.fault.id})`}</strong>
      <span>
        {laneLabel(lane[mark.lane]!.name)}, {seconds(mark.from)} to {seconds(mark.to)} (
        {span(mark.to - mark.from)})
      </span>
    </div>
  );
}

const legend = [
  ['done', 'completed'],
  ['open', 'never finished'],
  ['failed', 'failed on purpose'],
  ['charge', 'payment'],
  ['request', 'request'],
  ['fault', 'fault'],
] as const;

function Viewer({ timeline }: { timeline: Timeline }) {
  const { examples, end } = timeline;
  const [chosen, setChosen] = useState<number>();
  const [search, setSearch] = useState('');
  const [view, setView] = useState<View>(() => clamp({ from: 0, to: end }, end));
  const example = chosen === undefined ? undefined : examples[chosen];
  const term = search.trim();
  const highlight = useMemo(
    () => (term ? new Set([term]) : example ? new Set(example.ids) : undefined),
    [term, example],
  );
  const found = useMemo(
    () => (term ? timeline.spans.filter((s) => belongsTo(s, new Set([term]))) : []),
    [term, timeline],
  );
  const change = useCallback((next: (v: View) => View) => setView(next), []);
  const middle = (view.from + view.to) / 2;
  const tones = new Set<string>(timeline.spans.map((s) => (s.open ? 'open' : s.tone)));
  if (timeline.faults.length > 0) tones.add('fault');

  const choose = (index: number | undefined) => {
    setSearch('');
    setChosen(index);
    const next = index === undefined ? undefined : examples[index];
    setView(next ? around(next, end) : clamp({ from: 0, to: end }, end));
  };
  return (
    <>
      <div className="controls">
        <label>
          Finding{' '}
          <select
            value={chosen ?? ''}
            onChange={(e) => choose(e.target.value === '' ? undefined : Number(e.target.value))}
          >
            <option value="">{examples.length === 0 ? 'none in this run' : 'show everything'}</option>
            {examples.map((e, i) => (
              <option key={i} value={i}>
                {e.finding}: {e.summary}
              </option>
            ))}
          </select>
        </label>
        <label>
          ID{' '}
          <input
            type="search"
            placeholder="job-7"
            value={search}
            onChange={(e) => {
              setChosen(undefined);
              setSearch(e.target.value);
            }}
          />
        </label>
        {term && <span className="count">{found.length} marks</span>}
        <span className="buttons">
          <button type="button" onClick={() => setView(zoom(view, 0.5, middle, end))} aria-label="Zoom in">
            +
          </button>
          <button type="button" onClick={() => setView(zoom(view, 2, middle, end))} aria-label="Zoom out">
            −
          </button>
          <button type="button" onClick={() => setView(clamp({ from: 0, to: end }, end))}>
            Whole run
          </button>
        </span>
      </div>
      <div className="legend">
        {legend
          .filter(([tone]) => tones.has(tone))
          .map(([tone, name]) => (
            <span key={tone}>
              <i className={tone} /> {name}
            </span>
          ))}
        <span className="hint">Drag to move. Ctrl and scroll to zoom.</span>
      </div>
      <Chart timeline={timeline} view={view} setView={change} highlight={highlight} />
      {example && (
        <section className="story">
          <h2>{example.summary}</h2>
          <p className={example.violation ? 'violation' : undefined}>{example.because}</p>
          <ol>
            {example.story.map((s, i) => (
              <li key={i} className={s.fault ? 'fault' : undefined}>
                <time>{seconds(s.at)}</time> {s.text}
              </li>
            ))}
          </ol>
        </section>
      )}
    </>
  );
}

export function TimelinePage({
  name,
  system,
  load,
  children,
}: {
  name: string;
  system?: string | undefined;
  load: () => Promise<RunFiles>;
  children?: ReactNode;
}) {
  const loaded = useLoaded(name, async () => parseRun(await load()));
  return (
    <>
      <h1 className="run">
        {system && <>{system} </>}
        <code>{name}</code>
      </h1>
      <Loaded of={loaded}>
        {(timeline) => (
          <>
            <p className="facts">
              {timeline.events.toLocaleString('en')} events in {seconds(timeline.end, 0)},{' '}
              {new Set(timeline.faults.map((f) => f.id)).size} faults
            </p>
            <Viewer timeline={timeline} />
          </>
        )}
      </Loaded>
      {children}
    </>
  );
}

export function OwnRun() {
  const [run, setRun] = useState<{ name: string; files: File[] }>();
  const [over, setOver] = useState(false);
  const open = (list: FileList | null) => {
    const files = [...(list ?? [])];
    if (files.length > 0) setRun({ name: files[0]!.webkitRelativePath.split('/')[0] || 'your run', files });
  };
  if (run) {
    return (
      <TimelinePage key={run.name} name={run.name} load={() => readDropped(run.files)}>
        <p>
          <button type="button" onClick={() => setRun(undefined)}>
            Open another run
          </button>
        </p>
      </TimelinePage>
    );
  }
  return (
    <>
      <h1>Open a run</h1>
      <label
        className={over ? 'drop over' : 'drop'}
        onDragOver={(e: DragEvent) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e: DragEvent) => {
          e.preventDefault();
          setOver(false);
          open(e.dataTransfer.files);
        }}
      >
        <input type="file" multiple accept=".jsonl,.json,.gz" onChange={(e) => open(e.target.files)} />
        <strong>Drop the files of a run here, or click to choose them</strong>
        <span>
          <code>history.jsonl</code> and <code>ledger.jsonl</code>, and <code>findings.json</code> to see what
          was found. They are in <code>runs/&lt;run id&gt;/</code>. Nothing is uploaded: your browser reads
          them.
        </span>
      </label>
    </>
  );
}
