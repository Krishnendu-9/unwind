import { describe, expect, it } from 'vitest';
import { judge } from './judge.js';

const ideal = new Map([
  ['products 1 price', '10.00'],
  ['products 1 stock', '5'],
]);

describe('judge', () => {
  it('finds nothing wrong when both worlds are the same', () => {
    expect(judge(ideal, ideal, [])).toEqual({ hidden: [], asked: [], questions: 0, unneeded: 0 });
  });

  it('calls a wrong value hidden unless there was a question about that very value', () => {
    const undone = new Map([...ideal, ['products 1 price', '20.00']]);
    expect(judge(undone, ideal, []).hidden).toEqual(['products 1 price']);
    expect(judge(undone, ideal, [{ table: 'products', id: '1', column: 'stock' }])).toEqual({
      hidden: ['products 1 price'],
      asked: [],
      questions: 1,
      unneeded: 1,
    });
    expect(judge(undone, ideal, [{ table: 'products', id: '1', column: 'price' }])).toEqual({
      hidden: [],
      asked: ['products 1 price'],
      questions: 1,
      unneeded: 0,
    });
  });

  it('counts every value of a missing or extra row', () => {
    expect(judge(new Map(), ideal, []).hidden).toHaveLength(2);
    expect(judge(ideal, new Map(), []).hidden).toHaveLength(2);
  });

  it('does not mix up row 1 and row 11', () => {
    const undone = new Map([...ideal, ['products 11 price', '3.00']]);
    expect(judge(undone, ideal, [{ table: 'products', id: '1' }])).toMatchObject({
      hidden: ['products 11 price'],
      unneeded: 1,
    });
  });
});
