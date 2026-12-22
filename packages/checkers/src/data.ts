import type {
  EffectRow,
  FinalState,
  HistoryEvent,
  JobSpec,
  LedgerRow,
  WorkflowSpec,
} from '@faultline/protocol';

export function groupBy<T>(items: Iterable<T>, key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = out.get(k);
    if (group) group.push(item);
    else out.set(k, [item]);
  }
  return out;
}

/** One request to the system, from the producer's point of view. */
export interface Request {
  invoke: HistoryEvent;
  /** Missing only if the producer itself died. */
  outcome?: HistoryEvent;
}

export interface JobRecord {
  spec: JobSpec;
  request: Request;
  /** The system confirmed it took this job. */
  acknowledged: boolean;
  /** The system said it collapsed this job into another one. */
  deduplicated: boolean;
  effects: EffectRow[];
  final: FinalState;
}

export interface WorkflowRecord {
  spec: WorkflowSpec;
  requests: Request[];
  acknowledged: boolean;
  final: FinalState;
  /** The workflow function reached its end. Replays can record this more than once. */
  completions: HistoryEvent[];
}

/** A history and ledger, indexed once for all checkers. */
export interface RunData {
  history: readonly HistoryEvent[];
  effects: readonly EffectRow[];
  jobs: JobRecord[];
  workflows: WorkflowRecord[];
  concurrencyLimit: number | undefined;
}

function pairRequests(events: readonly HistoryEvent[]): Request[] {
  // Two requests with one ID can overlap. Which outcome belongs to which does not matter to any checker.
  const outcomes = events.filter((e) => e.phase !== 'invoke');
  return events
    .filter((e) => e.phase === 'invoke')
    .map((invoke, i) => ({ invoke, ...(outcomes[i] && { outcome: outcomes[i] }) }));
}

export function indexRun(history: readonly HistoryEvent[], ledger: readonly LedgerRow[]): RunData {
  const effects = ledger
    .filter((r): r is EffectRow => r.type === 'effect')
    .sort((a, b) => a.mono_start - b.mono_start);
  const byItem = groupBy(effects, (e) => e.job_or_step_id);
  const finals = new Map(
    history.filter((e) => e.op === 'final').map((e) => [e.id, e.data?.state as FinalState]),
  );
  const completions = groupBy(
    history.filter((e) => e.op === 'complete'),
    (e) => e.id,
  );
  const requests = (op: 'enqueue' | 'start_workflow') =>
    [
      ...groupBy(
        history.filter((e) => e.op === op),
        (e) => e.id,
      ),
    ].map(([id, events]) => [id, pairRequests(events)] as const);

  const jobs = requests('enqueue').map(([id, [request]]): JobRecord => {
    const { invoke, outcome } = request!;
    return {
      spec: invoke.data!.spec as JobSpec,
      request: request!,
      acknowledged: outcome?.phase === 'ok',
      deduplicated: outcome?.data?.deduplicated === true,
      effects: byItem.get(id) ?? [],
      final: finals.get(id) ?? 'unknown',
    };
  });
  const workflows = requests('start_workflow').map(([id, found]): WorkflowRecord => ({
    spec: found[0]!.invoke.data!.spec as WorkflowSpec,
    requests: found,
    acknowledged: found.some((r) => r.outcome?.phase === 'ok'),
    final: finals.get(id) ?? 'unknown',
    completions: completions.get(id) ?? [],
  }));
  const started = history.find((e) => e.op === 'marker' && e.id === 'workload');
  const limit = started?.data?.concurrencyLimit;
  return {
    history,
    effects,
    jobs,
    workflows,
    concurrencyLimit: typeof limit === 'number' ? limit : undefined,
  };
}
