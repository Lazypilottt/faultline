import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { propertyNames } from '@faultline/checkers';
import { workloadKinds } from '@faultline/protocol';
import { parse } from 'yaml';
import { z } from 'zod';
import { repoRoot } from './util.ts';

const manifest = z.strictObject({
  system: z.string().regex(/^[a-z0-9-]+$/),
  title: z.string(),
  /** A positive control: broken on purpose, in a way that this checker must catch. */
  control: z.strictObject({ caughtBy: z.enum(propertyNames), faults: z.string() }).optional(),
  runtime: z.enum(['node', 'python']).default('node'),
  /** Another base image, for a system whose adapter containers are never faulted. */
  base: z.string().optional(),
  workloads: z.array(z.enum(workloadKinds)).min(1),
  compose: z.string(),
  /** Extra compose files for other topologies, by name. */
  topologies: z.record(z.string(), z.string()).default({}),
});

export type Adapter = z.infer<typeof manifest> & { dir: string };

export function listAdapters(root = repoRoot): Adapter[] {
  const found: Adapter[] = [];
  for (const parent of ['adapters', 'controls']) {
    for (const name of readdirSync(join(root, parent))) {
      const dir = join(root, parent, name);
      const file = join(dir, 'adapter.yaml');
      // A leading underscore marks the template.
      if (name.startsWith('_') || !existsSync(file)) continue;
      const parsed = manifest.safeParse(parse(readFileSync(file, 'utf8')));
      if (!parsed.success) throw new Error(`${file}: ${z.prettifyError(parsed.error)}`);
      found.push({ ...parsed.data, dir });
    }
  }
  return found.sort((a, b) => a.system.localeCompare(b.system));
}

export function findAdapter(system: string): Adapter {
  const all = listAdapters();
  const adapter = all.find((a) => a.system === system);
  if (!adapter) {
    throw new Error(`no adapter for "${system}". Available: ${all.map((a) => a.system).join(', ')}`);
  }
  return adapter;
}
