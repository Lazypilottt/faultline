import { z } from 'zod';

export const faultTypes = ['kill', 'pause', 'partition', 'restart-db'] as const;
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
});
export type FaultEvent = z.infer<typeof faultEvent>;
