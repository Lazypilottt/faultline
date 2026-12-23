import { z } from 'zod';
import { jobOptions, workload, workloadKinds } from './workload.ts';

/**
 * The control protocol: JSON over HTTP, `POST /<operation>`, between the
 * controller and one adapter's control container.
 */
export const protocolVersion = 1;

export const operations = ['capabilities', 'setup', 'start_workload', 'stop_workload', 'teardown'] as const;
export type ControlOperation = (typeof operations)[number];

export const capabilities = z.object({
  protocolVersion: z.literal(protocolVersion),
  system: z.string(),
  /** Version of the library or server under test, read at run time. */
  version: z.string(),
  workloads: z.array(z.enum(workloadKinds)).min(1),
  options: z.array(z.enum(jobOptions)),
  /** The effective configuration, recorded with the run. */
  config: z.record(z.string(), z.unknown()),
  /** Clock readings, so the controller can line its own clock up. */
  clock: z.object({ mono: z.number(), wall: z.number() }),
});
export type Capabilities = z.infer<typeof capabilities>;

export const setupRequest = z.object({ workload });
export const startRequest = z.object({});

export const stopRequest = z.object({
  /** Record each item's final state and stop waiting for stragglers. */
  final: z.boolean(),
});
export type StopRequest = z.infer<typeof stopRequest>;

export const stopResponse = z.object({
  /**
   * Requests still being sent plus work the system has not finished. While draining
   * this may be a lower bound, but it is 0 only when nothing is left.
   */
  outstanding: z.number().int().nonnegative(),
});
export type StopResponse = z.infer<typeof stopResponse>;

export const okResponse = z.object({ ok: z.literal(true) });
export const errorResponse = z.object({ error: z.string() });
