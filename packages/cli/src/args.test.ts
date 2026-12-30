import { describe, expect, it } from 'vitest';
import { parseColumn, parseCopy, parseDuration, parseId, parseKey, UsageError } from './args.js';

describe('parseDuration', () => {
  it.each([
    ['30m', '30 minutes'],
    ['3h', '3 hours'],
    ['30d', '30 days'],
    ['1w', '1 weeks'],
  ])('reads %s as %s', (text, interval) => {
    expect(parseDuration(text)).toBe(interval);
  });

  it.each(['', '3', 'h', '-3h', '3 months', '1.5h', '3h; drop table x', '99999999999h'])(
    'refuses %j',
    (text) => {
      expect(() => parseDuration(text)).toThrow(UsageError);
    },
  );
});

describe('parseId', () => {
  it.each(['0', '-1', '1.5', 'x', '', '99999999999999999999'])('refuses %j', (text) => {
    expect(() => parseId(text, 'action')).toThrow(UsageError);
  });
  it('reads a whole number', () => {
    expect(parseId('12', 'action')).toBe(12);
  });
});

describe('parseColumn', () => {
  it.each([
    ['products.stock', 'products', 'stock'],
    ['public.products.Stock', 'public.products', 'stock'],
    ['"Odd.Table"."My ""Col"".x"', '"Odd.Table"', 'My "Col".x'],
  ])('splits %s', (text, table, column) => {
    expect(parseColumn(text)).toEqual({ table, column });
  });
  it.each(['stock', '.stock', 'products.', ''])('refuses %j', (text) => {
    expect(() => parseColumn(text)).toThrow(UsageError);
  });
});

describe('parseCopy', () => {
  const base = {
    table: 'orders',
    column: 'unit_price',
    sourceTable: 'products',
    sourceColumn: 'price',
  };
  it('reads a copy with and without its join', () => {
    const copy = 'orders.unit_price=products.price';
    expect(parseCopy([copy])).toEqual(base);
    expect(parseCopy([copy, 'via', 'product_id'])).toEqual({ ...base, via: ['product_id'] });
    expect(parseCopy([copy, 'via', 'a=b,c=d'])).toEqual({ ...base, join: { a: 'b', c: 'd' } });
  });
  it('reads quoted names that hold special characters', () => {
    expect(parseCopy(['"odd=table"."a""b"=products."c=d"'])).toEqual({
      table: '"odd=table"',
      column: 'a"b',
      sourceTable: 'products',
      sourceColumn: 'c=d',
    });
  });
  it('refuses many quotes at once instead of trying every way to pair them', () => {
    const began = performance.now();
    expect(() => parseCopy(['"'.repeat(60)])).toThrow(UsageError);
    expect(performance.now() - began).toBeLessThan(500);
  });
  it.each([
    [['orders.unit_price']],
    [['a.b=c.d', 'product_id']],
    [['a.b=c.d', 'via']],
    [['a.b=c.d', 'via', 'x,y=z']],
    [[]],
  ])('refuses %j', (args) => {
    expect(() => parseCopy(args)).toThrow(UsageError);
  });
});

describe('parseKey', () => {
  it('reads one value, or a value for each column', () => {
    expect(parseKey(['7'])).toBe('7');
    expect(parseKey(['order_id=1', 'line=a=b'])).toEqual({ order_id: '1', line: 'a=b' });
  });
  it.each([[[]], [['1', '2']], [['a=1', '2']], [['=1']]])('refuses %j', (args) => {
    expect(() => parseKey(args)).toThrow(UsageError);
  });
});
