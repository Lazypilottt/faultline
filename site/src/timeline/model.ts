import type { Report } from '@faultline/checkers';
import { historyEvent, ledgerRow, parseJsonl, type EffectRow, type HistoryEvent } from '@faultline/protocol';

export type Tone = 'done' | 'failed' | 'charge' | 'request';

/** One interval on the timeline. Times are in µs since the workload began. */
export interface Span {
  lane: number;
  /** Spans that overlap in one lane are stacked. */
  row: number;
  from: number;
  to: number;
  id: string;
  tone: Tone;
  attempt: number;
  /** It never finished. `to` is then the moment its node was killed, or the end of the run. */
  open: boolean;
  label: string;
}

export interface FaultBand {
  lane: number;
  from: number;
  to: number;
  id: string;
  type: string;
}

export interface Lane {
  name: string;
  rows: number;
  /** Many short marks that matter less, drawn small. */
  small: boolean;
}

export interface Example {
  /** `property/category`. */
  finding: string;
  violation: boolean;
  because: string;
  summary: string;
  ids: string[];
  /** From the first to the last thing that happened to these jobs. */
  from: number;
  to: number;
  /** The evidence in words, in order of time. */
  story: { at: number; text: string; fault: boolean }[];
}

export interface Timeline {
  lanes: Lane[];
  /** Sorted by lane, row and start, and never overlapping within a row. */
  spans: Span[];
  faults: FaultBand[];
  examples: Example[];
  end: number;
  events: number;
}

export interface RunFiles {
  history: string;
  ledger: string;
  findings?: string | undefined;
}

const verbs: Partial<Record<HistoryEvent['op'], string>> = {
  enqueue: 'enqueue',
  start_workflow: 'start',
};

/** Lanes from top to bottom: who asks, who works, what they depend on, the outside world. */
const laneOrder = (name: string) =>
  name === 'requests' ? 0 : name.startsWith('worker') ? 1 : name === 'mocks' ? 3 : 2;

export const laneLabel = (name: string) => (name === 'mocks' ? 'LLM, payments' : name);

export function parseRun(files: RunFiles): Timeline {
  const history = parseJsonl(files.history, historyEvent);
  const ledger = parseJsonl(files.ledger, ledgerRow);
  const report = files.findings ? (JSON.parse(files.findings) as Partial<Report>) : undefined;
  return buildTimeline(
    history,
    ledger.filter((r) => r.type === 'effect'),
    report,
  );
}

export function buildTimeline(
  history: readonly HistoryEvent[],
  effects: readonly EffectRow[],
  report?: Partial<Report>,
): Timeline {
  const zero =
    history.find((e) => e.op === 'marker' && e.id === 'workload')?.mono ??
    Math.min(history[0]?.mono ?? 0, effects[0]?.mono_start ?? Infinity);
  const at = (mono: number) => mono - zero;
  const last = (n: number, value: number) => Math.max(n, at(value));
  const end = effects.reduce(
    (n, e) => last(n, e.mono_end ?? e.mono_start),
    history.reduce((n, e) => last(n, e.mono), 1),
  );

  const applied = new Map<string, HistoryEvent>();
  /** For each node, when a kill was known to have worked. */
  const dead = new Map<string, number[]>();
  const bands: { node: string; from: number; to: number; id: string; type: string }[] = [];
  for (const e of history) {
    if (e.op !== 'fault') continue;
    if (e.data?.action === 'apply') {
      // From the request on, because the fault takes hold somewhere between it and the answer.
      if (e.phase === 'invoke') applied.set(e.id, e);
      else if (e.data.type === 'kill') {
        for (const node of e.data.targets as string[])
          dead.set(node, [...(dead.get(node) ?? []), at(e.mono)]);
      }
      continue;
    }
    const begin = applied.get(e.id);
    if (!begin || e.phase === 'invoke') continue;
    applied.delete(e.id);
    for (const node of begin.data!.targets as string[]) {
      bands.push({ node, from: at(begin.mono), to: at(e.mono), id: e.id, type: String(begin.data!.type) });
    }
  }
  for (const begin of applied.values()) {
    for (const node of begin.data!.targets as string[]) {
      bands.push({ node, from: at(begin.mono), to: end, id: begin.id, type: String(begin.data!.type) });
    }
  }
  bands.sort((a, b) => a.from - b.from);

  const loose: (Omit<Span, 'lane' | 'row'> & { node: string })[] = [];
  const asked = new Map<string, HistoryEvent[]>();
  for (const e of history) {
    const verb = verbs[e.op];
    if (!verb) continue;
    const key = `${verb} ${e.id}`;
    if (e.phase === 'invoke') {
      asked.set(key, [...(asked.get(key) ?? []), e]);
      continue;
    }
    const invoke = asked.get(key)?.shift();
    if (!invoke) continue;
    const answer = { ok: 'acknowledged', fail: 'refused', info: 'no clear answer' }[e.phase];
    const [from, to] = [at(invoke.mono), at(e.mono)];
    const label = `${key}: ${answer}`;
    loose.push({ node: 'requests', from, to, id: e.id, tone: 'request', attempt: 1, open: false, label });
  }
  for (const e of effects) {
    const from = at(e.mono_start);
    const open = e.mono_end === null;
    const to = open ? (dead.get(e.worker)?.find((k) => k >= from) ?? end) : at(e.mono_end!);
    const how = open ? 'never finished' : e.outcome === 'error' ? 'failed on purpose' : 'completed';
    const label = apiCall(e) ?? `${e.job_or_step_id} attempt ${e.attempt}: ${how}`;
    loose.push({
      node: e.worker,
      from,
      to,
      id: e.job_or_step_id,
      tone: e.outcome === 'error' ? 'failed' : e.kind === 'charge' ? 'charge' : 'done',
      attempt: e.attempt,
      open,
      label,
    });
  }

  const names = [...new Set([...loose.map((s) => s.node), ...bands.map((b) => b.node)])].sort(
    (a, b) => laneOrder(a) - laneOrder(b) || a.localeCompare(b, 'en', { numeric: true }),
  );
  const index = new Map(names.map((name, i) => [name, i]));
  const freeAt: number[][] = names.map(() => []);
  loose.sort((a, b) => a.from - b.from);
  const spans = loose.map(({ node, ...rest }): Span => {
    const lane = index.get(node)!;
    const rows = freeAt[lane]!;
    let row = rows.findIndex((free) => free <= rest.from);
    if (row === -1) row = rows.length;
    rows[row] = rest.to;
    return { ...rest, lane, row };
  });
  spans.sort((a, b) => a.lane - b.lane || a.row - b.row || a.from - b.from);

  return {
    lanes: names.map((name, i) => ({
      name,
      rows: Math.max(1, freeAt[i]!.length),
      small: name === 'requests',
    })),
    spans,
    faults: bands.map(({ node, ...band }) => ({ ...band, lane: index.get(node)! })),
    examples: (report?.findings ?? []).flatMap((f) =>
      f.examples.map((example): Example => ({
        finding: `${f.property}/${f.category}`,
        violation: f.kind === 'violation',
        because: f.claim ? `breaks: “${f.claim.quote}”` : (f.because ?? ''),
        summary: example.summary,
        ids: example.ids,
        ...tell(example.evidence, bands, at),
      })),
    ),
    end,
    events: history.length + effects.length,
  };
}

/** What the mock LLM and payments API saw, in words. */
function apiCall(e: EffectRow): string | undefined {
  const time = e.attempt > 1 ? `, time ${e.attempt}` : '';
  if (e.kind === 'llm') return `the LLM is called for ${e.job_or_step_id}${time}`;
  if (e.kind !== 'charge') return undefined;
  return `the customer is charged $${(Number(e.data?.amountCents) / 100).toFixed(2)}${time}`;
}

/** Faults this close to the evidence are part of the story. */
const nearby = 2e6;

function tell(
  evidence: readonly (HistoryEvent | EffectRow)[],
  bands: readonly { node: string; from: number; to: number; type: string }[],
  at: (mono: number) => number,
): Pick<Example, 'story' | 'from' | 'to'> {
  const story: Example['story'] = [];
  const finals: Example['story'] = [];
  const add = (time: number, text: string, fault = false) => story.push({ at: time, text, fault });
  const workers = new Set<string>();
  for (const e of evidence) {
    const api = 'effect_id' in e && apiCall(e);
    if (api) add(at(e.mono_start), api);
    else if ('effect_id' in e) {
      workers.add(e.worker);
      const what = `${e.job_or_step_id}, attempt ${e.attempt}`;
      add(at(e.mono_start), `${e.worker} starts ${what}`);
      if (e.mono_end === null) add(at(e.mono_start) + 1, `${e.worker} never finishes ${what}`);
      else add(at(e.mono_end), `${e.worker} ${e.outcome === 'ok' ? 'completes' : 'fails'} ${what}`);
    } else if (e.op === 'final') {
      finals.push({
        at: at(e.mono),
        text: `the system reports ${e.id} as ${String(e.data?.state)}`,
        fault: false,
      });
    } else if (e.op !== 'fault') {
      const phase = { invoke: 'sent', ok: 'acknowledged', fail: 'refused', info: 'without a clear answer' };
      add(at(e.mono), `${e.op === 'start_workflow' ? 'start of' : e.op} ${e.id} ${phase[e.phase]}`);
    }
  }
  // The final state is read at the very end, long after anything of interest.
  const times = (story.length > 0 ? story : finals).map((s) => s.at);
  const [from, to] = [Math.min(...times), Math.max(...times)];
  for (const b of bands) {
    if (b.from > to + nearby || b.to < from - nearby) continue;
    // What happens to a worker that had no part in this does not matter.
    if (b.node.startsWith('worker') && !workers.has(b.node)) continue;
    add(b.from, `${b.type} on ${b.node}`, true);
    if (b.to <= to + nearby) add(b.to, `${b.type} on ${b.node} is over`, true);
  }
  return { story: [...story, ...finals].sort((a, b) => a.at - b.at), from, to };
}

/** Does this span belong to one of these jobs or workflows, or to a step of one? */
export const belongsTo = (span: Pick<Span, 'id'>, ids: ReadonlySet<string>) =>
  ids.has(span.id) || (span.id.includes('/') && ids.has(span.id.slice(0, span.id.indexOf('/'))));
