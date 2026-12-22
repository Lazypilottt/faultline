import {
  capabilities,
  errorResponse,
  okResponse,
  stopResponse,
  type Capabilities,
  type ControlOperation,
  type StopRequest,
  type StopResponse,
  type Workload,
} from '@faultline/protocol';
import type { z } from 'zod';

/** The controller's side of the control protocol. */
export class ControlClient {
  readonly #base: string;

  constructor(port: number) {
    this.#base = `http://127.0.0.1:${port}`;
  }

  async #call<T>(op: ControlOperation, body: unknown, schema: z.ZodType<T>, timeoutMs: number): Promise<T> {
    const response = await fetch(`${this.#base}/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const value: unknown = await response.json();
    if (!response.ok) {
      const parsed = errorResponse.safeParse(value);
      throw new Error(`${op}: ${parsed.success ? parsed.data.error : `HTTP ${response.status}`}`);
    }
    return schema.parse(value);
  }

  capabilities(): Promise<Capabilities> {
    return this.#call('capabilities', {}, capabilities, 5000);
  }

  async setup(workload: Workload): Promise<void> {
    await this.#call('setup', { workload }, okResponse, 120_000);
  }

  async startWorkload(): Promise<void> {
    await this.#call('start_workload', {}, okResponse, 10_000);
  }

  stopWorkload(request: StopRequest): Promise<StopResponse> {
    return this.#call('stop_workload', request, stopResponse, 60_000);
  }

  async teardown(): Promise<void> {
    await this.#call('teardown', {}, okResponse, 15_000);
  }
}
