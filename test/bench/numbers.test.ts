import { expect, it } from 'vitest';
import { change, median, percentile, size, time } from './numbers.js';

it('finds the middle and the slow end of a list', () => {
  expect(median([5, 1, 3])).toBe(3);
  expect(median([4, 1, 3, 2])).toBe(2.5);
  const values = Array.from({ length: 200 }, (_, n) => 200 - n);
  expect(percentile(values, 50)).toBe(100);
  expect(percentile(values, 99)).toBe(198);
  expect(percentile([7], 99)).toBe(7);
});

it('refuses to make up a number when nothing was measured', () => {
  expect(() => median([])).toThrow('Nothing was measured');
  expect(() => percentile([], 99)).toThrow('Nothing was measured');
});

it('writes numbers for people', () => {
  expect([time(0.0815), time(2.345), time(870.4), time(8123)]).toEqual([
    '0.08 ms',
    '2.3 ms',
    '870 ms',
    '8.1 s',
  ]);
  expect([size(692), size(692e6), size(1.25e9)]).toEqual(['692 bytes', '692 MB', '1.3 GB']);
  expect([change(100, 75), change(100, 130), change(50, 700)]).toEqual(['−25%', '+30%', '14×']);
});
