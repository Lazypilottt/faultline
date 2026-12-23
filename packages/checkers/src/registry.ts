import { z } from 'zod';
import { faultTypes, jobOptions, type FaultEvent, type WorkloadKind } from '@faultline/protocol';
import { propertyNames } from './properties.ts';

const source = {
  /** Copied word for word. Never a paraphrase, and never stronger than the original. */
  quote: z.string().min(1),
  /** A web page, or for Faultline's own queues a path in this repository. */
  url: z.union([z.url(), z.string().regex(/^(adapters|controls)\/[\w/.-]+$/)]),
  /**
   * The documentation's own source file at a fixed commit, if it is public. It
   * lets `faultline quotes` prove that the quote was there on that day.
   */
  source: z
    .string()
    .regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/blob\/[0-9a-f]{40}\/.+$/)
    .optional(),
  retrieved: z.iso.date(),
};

/** When a claim applies. Everything listed has to hold. */
const conditions = z.strictObject({
  workload: z.enum(['jobs', 'workflows']).optional(),
  /** Job options that must be in use. */
  options: z.array(z.enum(jobOptions)).optional(),
  /** The promise is only made for normal operation. */
  withoutFaults: z.boolean().optional(),
  /** Fault types under which the documentation does not make this promise. */
  notUnder: z.array(z.enum(faultTypes)).optional(),
  /** Conditions that the harness cannot check, for the reader. */
  note: z.string().optional(),
});

export const claim = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  property: z.enum(propertyNames),
  ...source,
  conditions: conditions.default({}),
  params: z
    .strictObject({
      n: z.number().int().positive().optional(),
      count: z.enum(['attempts', 'errors', 'executions']).optional(),
      extra: z.number().int().nonnegative().optional(),
      toleranceMs: z.number().nonnegative().optional(),
      window: z.enum(['unfinished', 'forever']).optional(),
    })
    .default({}),
});
export type Claim = z.infer<typeof claim>;

export const guarantees = z
  .strictObject({
    system: z.string(),
    /** The versions these claims were read for, as a semver range. */
    versions: z.string(),
    claims: z.array(claim),
    /** Behaviour the documentation explicitly allows. It turns an anomaly into an expected one. */
    allowances: z
      .array(z.strictObject({ property: z.enum(propertyNames), ...source, note: z.string().optional() }))
      .default([]),
    /** What the documentation recommends for side effects. Agent runs in the recommended style follow it. */
    recommendations: z.array(z.strictObject({ ...source, note: z.string().optional() })).default([]),
    /** Places where the documentation can be read in more than one way. Never judged strictly. */
    ambiguities: z.array(z.strictObject({ topic: z.string(), ...source, note: z.string() })).default([]),
  })
  .superRefine((g, ctx) => {
    const seen = new Set<string>();
    for (const c of g.claims) {
      if (seen.has(c.id)) ctx.addIssue({ code: 'custom', message: `duplicate claim id "${c.id}"` });
      seen.add(c.id);
    }
  });
export type Guarantees = z.infer<typeof guarantees>;

/** What the judge needs to know about a run to decide which claims apply. */
export interface RunContext {
  system: string;
  version: string;
  workload: WorkloadKind;
  options: readonly string[];
  faults: readonly FaultEvent[];
}

/** Why a claim does not apply to a run, or undefined if it does. */
export function whyNot(
  c: Claim,
  run: Pick<RunContext, 'workload' | 'options' | 'faults'>,
): string | undefined {
  const { workload, options = [], withoutFaults, notUnder = [] } = c.conditions;
  // Agent runs are workflows too.
  const kind = run.workload === 'agents' ? 'workflows' : run.workload;
  if (workload && workload !== kind) return `it is about ${workload}`;
  const absent = options.find((o) => !run.options.includes(o));
  if (absent) return `the run did not use ${absent}`;
  if (withoutFaults && run.faults.length > 0) return 'it is about normal operation, without faults';
  const fault = run.faults.find((f) => (notUnder as string[]).includes(f.type));
  if (fault) return `it does not cover ${fault.type} faults`;
  return undefined;
}
