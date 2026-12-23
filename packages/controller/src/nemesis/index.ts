import type { FaultEvent, HistoryEvent } from '@faultline/protocol';
import type { Cluster } from '../cluster.ts';
import { errorText, monoUs, sleep } from '../util.ts';
import { apply, healAll, undo } from './actions.ts';

export { generateSchedule, parseFaults, type FaultSpec } from './schedule.ts';

/** Carries out a schedule and records what really happened, and when. */
export class Nemesis {
  readonly #cluster: Cluster;
  readonly log: HistoryEvent[] = [];
  /** Faults that could not be applied or undone as planned. */
  readonly problems: string[] = [];

  constructor(cluster: Cluster) {
    this.#cluster = cluster;
  }

  #record(event: Pick<HistoryEvent, 'op' | 'phase' | 'id' | 'data'>): void {
    this.log.push({ ...event, node: 'nemesis', wall: Date.now(), mono: monoUs() });
  }

  async #act(event: FaultEvent, action: 'apply' | 'undo'): Promise<boolean> {
    const { type, targets, durationMs, params } = event;
    const data = { action, type, targets, durationMs, ...(params && { params }) };
    this.#record({ op: 'fault', phase: 'invoke', id: event.id, data });
    try {
      await (action === 'apply' ? apply : undo)(this.#cluster, event);
      this.#record({ op: 'fault', phase: 'ok', id: event.id, data });
      return true;
    } catch (error) {
      const message = errorText(error);
      this.problems.push(`${event.id} (${event.type} ${event.targets.join('+')}) ${action}: ${message}`);
      this.#record({ op: 'fault', phase: 'info', id: event.id, data: { ...data, error: message } });
      return false;
    }
  }

  /** Run every fault at its time. Resolves when the last one is undone. */
  async run(schedule: readonly FaultEvent[], signal?: AbortSignal): Promise<void> {
    const began = performance.now();
    await Promise.all(
      schedule.map(async (event) => {
        await sleep(event.at - (performance.now() - began), signal);
        await this.#act(event, 'apply');
        await sleep(event.durationMs, signal);
        await this.#act(event, 'undo');
      }),
    );
  }

  async heal(): Promise<void> {
    this.#record({ op: 'marker', phase: 'invoke', id: 'heal' });
    await healAll(this.#cluster);
    this.#record({ op: 'marker', phase: 'ok', id: 'heal' });
  }
}
