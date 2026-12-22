import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { listAdapters } from '../src/adapters.ts';
import { readGuarantees } from '../src/check.ts';
import { repoRoot } from '../src/util.ts';

const dir = join(repoRoot, 'guarantees');
const files = readdirSync(dir).filter((f) => f.endsWith('.yaml'));

describe('guarantee files', () => {
  test.each(files)('%s is valid and named after its system', (file) => {
    const g = readGuarantees(join(dir, file));
    expect(`${g.system}.yaml`).toBe(file);
    for (const { url } of [...g.claims, ...g.allowances, ...g.ambiguities]) {
      if (!url.startsWith('http')) expect(existsSync(join(repoRoot, url)), url).toBe(true);
    }
  });

  test('every system has one', () => {
    for (const a of listAdapters()) expect(files).toContain(`${a.control ? 'controls' : a.system}.yaml`);
  });
});
