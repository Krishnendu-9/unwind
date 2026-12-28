import { describe, expect, it } from 'vitest';
import type { WriteItem } from './planner/plan-types.js';
import { batchWrites } from './write.js';

function restore(id: number, step: number, column = 'code', table = 'badge'): WriteItem {
  const pk = `{"id": ${id}}`;
  return {
    id: `${id} ${column}`,
    step,
    kind: 'restore_value',
    table,
    pk,
    column,
    from: '1',
    to: '2',
  };
}

function shape(writes: WriteItem[]): string[][] {
  return batchWrites(writes).map((batch) => batch.map(({ pk }) => pk));
}

describe('batchWrites', () => {
  it('puts independent rows of the same shape in one statement', () => {
    expect(shape([restore(1, 0), restore(2, 0)])).toEqual([['{"id": 1}', '{"id": 2}']]);
  });

  it('never puts rows that depend on each other in one statement', () => {
    expect(shape([restore(3, 0), restore(2, 1), restore(1, 2)])).toEqual([
      ['{"id": 3}'],
      ['{"id": 2}'],
      ['{"id": 1}'],
    ]);
  });

  it('writes all columns of a row together', () => {
    const [batch] = batchWrites([restore(1, 0, 'a'), restore(1, 0, 'b')]);
    expect(batch).toMatchObject([{ kind: 'update', values: { a: '2', b: '2' } }]);
  });

  it('keeps different tables and different columns apart', () => {
    expect(
      shape([restore(1, 0), restore(1, 0, 'code', 'locker'), restore(2, 0, 'name')]),
    ).toHaveLength(3);
  });
});
