import { z } from 'zod';

export const faultTypes = [
  'kill',
  'pause',
  'partition',
  'restart-db',
  /** Wall clocks jump or drift. Monotonic clocks stay right, as on a real machine. */
  'clock-skew',
  /** Slow, jittery and sometimes narrow connections to the broker or database. */
  'latency',
  /** Every connection to the broker or database is cut, and new ones are refused. */
  'drop-connections',
  /** The disk of the broker or database fills up. */
  'disk-full',
  /** The primary database dies and its replica takes over. */
  'failover',
] as const;
export const faultType = z.enum(faultTypes);
export type FaultType = z.infer<typeof faultType>;

/** Roles the nemesis may touch. The witness and control roles are not here on purpose. */
export const faultableRoles = ['worker', 'server', 'db'] as const;
export const faultableRole = z.enum(faultableRoles);
export type FaultableRole = z.infer<typeof faultableRole>;

export const faultEvent = z.object({
  id: z.string(),
  type: faultType,
  /** When to apply it, in ms after the workload starts. */
  at: z.number().int().nonnegative(),
  /** How long until it is undone. */
  durationMs: z.number().int().nonnegative(),
  /** Node names. For a partition, the nodes cut off from everyone else. */
  targets: z.array(z.string()).min(1),
  /** How strong the fault is, for types that have a strength. */
  params: z.record(z.string(), z.number()).optional(),
});
export type FaultEvent = z.infer<typeof faultEvent>;
