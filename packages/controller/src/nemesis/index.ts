import type { FaultEvent, HistoryEvent } from '@faultline/protocol';
import type { Cluster } from '../cluster.ts';
import { errorText, monoUs, sleep } from '../util.ts';
import { apply, healAll, undo } from './actions.ts';
import { occupied } from './schedule.ts';

export { generateSchedule, parseFaults, type FaultSpec } from './schedule.ts';

type Actions = Record<'apply' | 'undo', (cluster: Cluster, event: FaultEvent) => Promise<void>>;

/** Carries out a schedule and records what really happened, and when. */
export class Nemesis {
  readonly #cluster: Cluster;
  readonly #actions: Actions;
  readonly log: HistoryEvent[] = [];
  /** Faults that could not be applied or undone as planned. */
  readonly problems: string[] = [];

  constructor(cluster: Cluster, actions: Actions = { apply, undo }) {
    this.#cluster = cluster;
    this.#actions = actions;
  }

  #record(event: Pick<HistoryEvent, 'op' | 'phase' | 'id' | 'data'>): void {
    this.log.push({ ...event, node: 'nemesis', wall: Date.now(), mono: monoUs() });
  }

  async #act(event: FaultEvent, action: 'apply' | 'undo'): Promise<boolean> {
    const { type, targets, durationMs, params } = event;
    const data = { action, type, targets, durationMs, ...(params && { params }) };
    this.#record({ op: 'fault', phase: 'invoke', id: event.id, data });
    try {
      await this.#actions[action](this.#cluster, event);
      this.#record({ op: 'fault', phase: 'ok', id: event.id, data });
      return true;
    } catch (error) {
      const message = errorText(error);
      this.problems.push(`${event.id} (${event.type} ${event.targets.join('+')}) ${action}: ${message}`);
      this.#record({ op: 'fault', phase: 'info', id: event.id, data: { ...data, error: message } });
      return false;
    }
  }

  /**
   * Run every fault at its time. Resolves when the last one is undone.
   *
   * A fault waits until earlier ones on the same nodes are really undone, which takes longer on a
   * busy host than the schedule allows for. A failover that did not wait could promote a standby
   * that is still catching up. Committed rows would be lost, and the system under test blamed.
   */
  async run(schedule: readonly FaultEvent[], signal?: AbortSignal): Promise<void> {
    const began = performance.now();
    const planned: { nodes: string[]; undone: Promise<void> }[] = [];
    for (const event of schedule.toSorted((a, b) => a.at - b.at)) {
      const nodes = occupied(event, this.#cluster.nodes);
      const before = planned.filter((p) => p.nodes.some((n) => nodes.includes(n))).map((p) => p.undone);
      const act = async () => {
        await sleep(event.at - (performance.now() - began), signal);
        await Promise.all(before);
        await this.#act(event, 'apply');
        await sleep(event.durationMs, signal);
        await this.#act(event, 'undo');
      };
      planned.push({ nodes, undone: act() });
    }
    await Promise.all(planned.map((p) => p.undone));
  }

  async heal(): Promise<void> {
    this.#record({ op: 'marker', phase: 'invoke', id: 'heal' });
    await healAll(this.#cluster);
    this.#record({ op: 'marker', phase: 'ok', id: 'heal' });
  }
}
