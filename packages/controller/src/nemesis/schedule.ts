import {
  faultTypes,
  faultableRoles,
  Rng,
  type FaultableRole,
  type FaultEvent,
  type FaultType,
} from '@faultline/protocol';
import type { Node } from '../cluster.ts';
import { parseDuration } from '../util.ts';

export interface FaultSpec {
  type: FaultType;
  /** Not used by `latency` and `drop-connections`, which act on the nodes behind the proxy. */
  role: FaultableRole;
  minMs: number;
  maxMs: number;
}

/** Default role and how long the fault lasts. */
const defaults: Record<FaultType, [FaultableRole, number, number]> = {
  kill: ['worker', 1000, 5000],
  pause: ['worker', 5000, 15_000],
  partition: ['worker', 5000, 20_000],
  'restart-db': ['db', 0, 2000],
  'clock-skew': ['worker', 10_000, 40_000],
  latency: ['db', 5000, 30_000],
  'drop-connections': ['db', 500, 5000],
  'disk-full': ['db', 5000, 15_000],
  failover: ['db', 3000, 10_000],
};

/** What each fault can be aimed at. */
const allowedRoles: Record<FaultType, readonly FaultableRole[]> = {
  kill: faultableRoles,
  pause: faultableRoles,
  partition: ['worker'],
  'restart-db': ['db'],
  'clock-skew': ['worker'],
  latency: ['db'],
  'drop-connections': ['db'],
  'disk-full': ['db'],
  failover: ['db'],
};

/** Parse `kill,pause:server,partition@10s-30s`: type, optional role, optional length. */
export function parseFaults(text: string): FaultSpec[] {
  if (text === '' || text === 'none') return [];
  return text.split(',').map((part) => {
    const match = /^([a-z-]+)(?::([a-z]+))?(?:@([\w.]+)(?:-([\w.]+))?)?$/.exec(part.trim());
    const type = faultTypes.find((t) => t === match?.[1]);
    if (!match || !type) {
      throw new Error(`unknown fault "${part}". Known faults: ${faultTypes.join(', ')}`);
    }
    const [defaultRole, defaultMin, defaultMax] = defaults[type];
    const role = match[2] ? allowedRoles[type].find((r) => r === match[2]) : defaultRole;
    if (!role) {
      throw new Error(`${type} cannot target "${match[2]}". Allowed: ${allowedRoles[type].join(', ')}`);
    }
    const minMs = match[3] ? parseDuration(match[3]) : defaultMin;
    const maxMs = match[4] ? parseDuration(match[4]) : match[3] ? minMs : defaultMax;
    if (maxMs < minMs) throw new Error(`"${part}": the longest duration is below the shortest`);
    return { type, role, minMs, maxMs };
  });
}

export interface ScheduleOptions {
  seed: number;
  durationMs: number;
  faults: readonly FaultSpec[];
  /** Faults per minute, on average. */
  intensity: number;
  nodes: readonly Node[];
}

/** How strong a fault is. */
function strength(type: FaultType, rng: Rng): Record<string, number> | undefined {
  if (type === 'clock-skew') {
    const offsetMs = rng.int(2, 120) * 1000 * (rng.chance(0.5) ? 1 : -1);
    // One in four clocks also runs up to 20% too fast.
    return { offsetMs, ratePercent: rng.chance(0.25) ? rng.int(101, 120) : 100 };
  }
  if (type === 'latency') {
    const latencyMs = rng.int(50, 1000);
    return {
      latencyMs,
      jitterMs: rng.int(0, latencyMs),
      // One in four connections is also narrow.
      ...(rng.chance(0.25) && { kilobytesPerSec: rng.int(5, 100) }),
    };
  }
  return undefined;
}

/** Time a node gets to recover before the next fault may hit it. */
const settleMs = 2000;

/** Nodes a fault needs to itself. A partition also needs a stable database address. */
export function occupied(event: FaultEvent, nodes: readonly Node[]): string[] {
  if (event.type !== 'partition') return event.targets;
  return [
    ...event.targets,
    ...nodes.filter((n) => n.role === 'db' || n.role === 'server').map((n) => n.name),
  ];
}

/**
 * Generate the fault schedule. This is a pure function of its options, so the
 * same seed and options always give the same schedule. Faults on different
 * nodes may overlap; faults on the same node never do.
 */
export function generateSchedule(o: ScheduleOptions): FaultEvent[] {
  if (o.faults.length === 0) return [];
  const rng = new Rng(o.seed, 'faults');
  const count = Math.max(1, Math.round((o.intensity * o.durationMs) / 60_000));
  const usable = o.faults.map((spec) => {
    const viaProxy = spec.type === 'latency' || spec.type === 'drop-connections';
    const names = o.nodes.filter((n) => (viaProxy ? n.proxied : n.role === spec.role)).map((n) => n.name);
    if (names.length === 0)
      throw new Error(`${spec.type}: this cluster has no "${viaProxy ? 'proxied' : spec.role}" node`);
    return { spec, names };
  });

  const drafts = Array.from({ length: count }, (_, i) => {
    // Take each fault type in turn before drawing at random, so a short run covers all of them.
    const { spec, names } = i < usable.length ? usable[i]! : rng.pick(usable);
    const durationMs = rng.int(spec.minMs, spec.maxMs);
    let targets: string[];
    if (spec.type === 'partition') {
      targets = rng.shuffle(names).slice(0, rng.int(1, Math.max(1, names.length - 1)));
    } else if (spec.type === 'failover') {
      // Which of the two is the primary depends on the failovers before this one.
      targets = [...names];
    } else targets = [rng.pick(names)];
    const at = rng.int(1000, o.durationMs);
    const params = strength(spec.type, rng);
    return { type: spec.type, durationMs, targets: targets.sort(), at, ...(params && { params }) };
  }).sort((a, b) => a.at - b.at);

  const freeAt = new Map<string, number>();
  const events: FaultEvent[] = [];
  for (const draft of drafts) {
    const event: FaultEvent = { id: '', ...draft };
    const needs = occupied(event, o.nodes);
    event.at = Math.max(event.at, ...needs.map((n) => freeAt.get(n) ?? 0));
    // Faults that no longer fit are dropped, so the run always ends healed.
    if (event.at + event.durationMs > o.durationMs) continue;
    for (const n of needs) freeAt.set(n, event.at + event.durationMs + settleMs);
    events.push(event);
  }
  events.sort((a, b) => a.at - b.at);
  events.forEach((event, i) => (event.id = `fault-${i + 1}`));
  return events;
}
