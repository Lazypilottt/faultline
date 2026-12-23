import { guarantees } from '@faultline/checkers';
import { expect, test } from 'vitest';
import { checkQuotes, plainText } from '../src/quotes.ts';

const source = `https://github.com/acme/docs/blob/${'a'.repeat(40)}/guide.md`;
const file = (quote: string, more: object = { source }) =>
  guarantees.parse({
    system: 'demo',
    versions: '*',
    claims: [
      {
        id: 'a',
        property: 'no_lost_work',
        quote,
        url: 'https://acme.dev/guide',
        retrieved: '2026-01-01',
        ...more,
      },
    ],
  });
const page = '- **At-least-once\n  delivery**: jobs that crash [run _again_](x.md), so it’s `safe`.';

test('formatting does not matter, words do', async () => {
  const seen: string[] = [];
  const fetchText = (url: string) => {
    seen.push(url);
    return Promise.resolve(page);
  };
  const good = await checkQuotes(
    file("At-least-once delivery: jobs that crash run again, so it's safe."),
    fetchText,
  );
  expect(good[0]!.problem).toBeUndefined();
  expect(seen).toEqual([`https://raw.githubusercontent.com/acme/docs/${'a'.repeat(40)}/guide.md`]);
  const stronger = await checkQuotes(file('jobs that crash always run again'), fetchText);
  expect(stronger[0]!.problem).toContain('not found');
});

test('a missing source or a failed download is a problem, not a pass', async () => {
  const down = () => Promise.reject(new Error('HTTP 404'));
  expect((await checkQuotes(file('x', {}), down))[0]!.problem).toContain('no source');
  expect((await checkQuotes(file('x'), down))[0]!.problem).toContain('404');
});

test('plainText strips links, emphasis, code and reStructuredText roles', () => {
  expect(plainText('See [the *guide*](a.md) and :setting:`task_acks_late` or ``x``.')).toBe(
    'See the guide and task_acks_late or x.',
  );
});
