import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { canonical, sameValue, subtract, toJsonObject } from './values.js';

describe('sameValue', () => {
  it.each([
    ['10.00', '10'],
    ['0.0', '0'],
    ['100', '100.000'],
    ['{"a": 1.50}', '{"a": 1.5}'],
  ])('treats %s and %s as equal', (a, b) => {
    expect(sameValue(a, b)).toBe(true);
  });

  it.each([
    ['100', '1'],
    ['10', '"10"'],
    ['"1.0"', '"1"'],
    ['"say \\"1.0\\""', '"say \\"1\\""'],
    ['{"a": "x\\\\", "b": "1.0"}', '{"a": "x\\\\", "b": "1"}'],
    ['["\\"", "1.0"]', '["\\"", "1"]'],
    ['9007199254740993', '9007199254740992'],
    ['null', '0'],
  ])('treats %s and %s as different', (a, b) => {
    expect(sameValue(a, b)).toBe(false);
  });

  it('compares very long texts', () => {
    const long = 'a'.repeat(12 * 1024 * 1024);
    // Not toEqual, which would print them.
    expect(sameValue(`"${long}"`, `"${long}"`)).toBe(true);
    expect(sameValue(`{"a": "${long}", "n": 1.0}`, `{"a": "${long}", "n": 1}`)).toBe(true);
    expect(sameValue(`{"a": "${long}1.0"}`, `{"a": "${long}1"}`)).toBe(false);
  });

  it('never treats a missing value as equal', () => {
    expect(sameValue(undefined, undefined)).toBe(false);
  });
});

describe('subtract', () => {
  it.each([
    ['50', '-40', '90'],
    ['0.3', '0.1', '0.2'],
    ['1', '0.001', '0.999'],
    ['-0.05', '0.05', '-0.10'],
    ['9007199254740993', '1', '9007199254740992'],
  ])('%s - %s = %s', (a, b, result) => {
    expect(subtract(a, b)).toBe(result);
  });

  it.each(['null', '"NaN"', '"12"', 'true'])('refuses %s', (value) => {
    expect(subtract(value, '1')).toBeUndefined();
    expect(subtract('1', value)).toBeUndefined();
  });

  it('undoes itself for any two decimals', () => {
    const decimal = fc.tuple(fc.bigInt(), fc.integer({ min: 0, max: 12 })).map(([units, scale]) => {
      const digits = units
        .toString()
        .replace('-', '')
        .padStart(scale + 1, '0');
      const whole = digits.slice(0, digits.length - scale);
      const text = scale === 0 ? whole : `${whole}.${digits.slice(-scale)}`;
      return units < 0n ? `-${text}` : text;
    });
    fc.assert(
      fc.property(decimal, decimal, (a, b) => {
        const difference = subtract(a, b);
        expect(sameValue(subtract(a, difference ?? ''), b)).toBe(true);
      }),
    );
  });
});

it('toJsonObject keeps every digit', () => {
  expect(toJsonObject({ id: '9007199254740993', 'a "b"': '1.50' })).toBe(
    '{"id": 9007199254740993, "a \\"b\\"": 1.50}',
  );
  expect(canonical('{"id": 1.0}')).toBe('{"id": 1}');
});
