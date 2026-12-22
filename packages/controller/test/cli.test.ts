import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';

test('--help lists the commands', () => {
  const out = execFileSync('pnpm', ['-s', 'faultline', '--help'], { encoding: 'utf8' });
  for (const name of ['run', 'check', 'shrink', 'repro', 'report', 'ci']) {
    expect(out).toMatch(new RegExp(`^  ${name}\\b`, 'm'));
  }
});
