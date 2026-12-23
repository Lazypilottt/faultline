import { expect, test } from 'vitest';
import { overloadWarnings, stalledUs } from '../src/pressure.ts';

test('reads the total from a pressure file', () => {
  const text =
    'some avg10=1.53 avg60=0.87 avg300=0.60 total=123456\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=99\n';
  expect(stalledUs(text)).toBe(123456);
  expect(() => stalledUs('nonsense')).toThrow('not a pressure file');
});

test('warns about an overloaded host only', () => {
  expect(overloadWarnings(undefined)).toEqual([]);
  expect(overloadWarnings({ cpu: 20, io: 10, memory: 0 })).toEqual([]);
  expect(overloadWarnings({ cpu: 90, io: 10, memory: 0 })).toEqual([
    'the host was short of cpu for 90% of the run, so do not trust the timings',
  ]);
});
