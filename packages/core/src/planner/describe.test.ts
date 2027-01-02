import { describe, expect, it } from 'vitest';
import { describePreview, describeResult, rowNames } from './describe.js';
import type { Write } from './plan-types.js';
import { planUndo } from './plan.js';
import { change, later, pk, snapshot } from './test-support.js';

const shoe = {
  id: '1',
  name: '"Red shoe"',
  description: '""',
  price: '10.00',
  stock: '100',
  updated_at: '"2026-12-01"',
};
const hat = { ...shoe, id: '2', name: '"Hat"' };
const wrong = (row: typeof shoe): typeof shoe => ({ ...row, price: '99.00' });

const plan = planUndo(
  snapshot({
    changes: [change(1, 'products', shoe, wrong(shoe)), change(1, 'products', hat, wrong(hat))],
    laterChanges: [later(2, 2, 'products.price', 2)],
    rows: { products: [wrong(shoe), { ...hat, price: '45.00' }] },
  }),
);
const names = rowNames([
  { table: 'public.products', pk: pk(1), before: shoe, after: wrong(shoe) },
  { table: 'public.products', pk: pk(2), before: hat, after: wrong(hat) },
]);

describe('describePreview', () => {
  it('says what goes back and what is asked, with the names of the rows', () => {
    const preview = describePreview(plan, { names });
    expect(preview.fingerprint).toBe(plan.fingerprint);
    expect(preview.changes).toEqual([
      {
        text: '1 product: price goes back to the old value',
        at: null,
        total: 1,
        rows: [
          { key: 'id 1', name: 'Red shoe', now: '99.00', undone: '10.00', by: null, at: null },
        ],
      },
    ]);
    const [question] = preview.questions;
    expect(question).toMatchObject({
      id: 'q1',
      total: 1,
      itemIds: plan.groups[0]?.itemIds,
      rows: [{ key: 'id 2', name: 'Hat', now: '45.00', undone: '10.00' }],
    });
    expect(question?.rows[0]?.by).toEqual(expect.any(String));
  });

  it('shows only so many rows, but always says how many there are', () => {
    const preview = describePreview(plan, { names, maxRows: 0 });
    expect(preview.changes[0]).toMatchObject({ total: 1, rows: [] });
    expect(preview.questions[0]).toMatchObject({ total: 1, rows: [] });
    expect(preview.questions[0]?.itemIds).toHaveLength(1);
  });

  it('removes characters that could fake other text', () => {
    const label = 'Harmless\u202egnp.exe';
    const preview = describePreview({ ...plan, action: { ...plan.action, label } });
    expect(preview.action.label).toBe('Harmless gnp.exe');
  });
});

describe('describeResult', () => {
  it('says that nothing changed if the undo did not happen', () => {
    for (const result of [
      { status: 'stale', plan } as const,
      { status: 'unchanged', plan } as const,
      { status: 'failed', reason: 'no\u202espace', plan } as const,
    ]) {
      const view = describeResult(result);
      expect(view).toMatchObject({ status: result.status, undoActionId: null, done: [], left: [] });
      expect(view.message).toContain('Nothing was changed.');
    }
    expect(describeResult({ status: 'failed', reason: 'no\u202espace', plan }).info).toEqual([
      'Reason: no space',
    ]);
  });
});

describe('describeResult after an undo', () => {
  const written = (one: Write): string[] =>
    describeResult({
      status: 'applied',
      undoActionId: 9,
      runId: 1,
      plan,
      written: [{ id: 'w1', step: 0, ...one }],
      kept: [],
      sideEffects: [],
      lateCopies: [],
      lateCheckFailed: null,
      askedBy: null,
    }).done;
  const cell = { table: 'public.products', pk: pk(1) };

  it('says what was done, not what will be done', () => {
    expect(
      written({ kind: 'restore_value', ...cell, column: 'price', from: '99', to: '10' }),
    ).toEqual(['1 product: price went back to the old value']);
    const counter = { kind: 'reverse_delta', ...cell, column: 'stock', from: '50' } as const;
    expect(written({ ...counter, delta: '-40', expectedAfter: '90' })).toEqual([
      '1 product: stock had 40 added back (50 became 90), and later changes were kept',
    ]);
    expect(written({ ...counter, delta: '5', expectedAfter: '45' })).toEqual([
      '1 product: stock had 5 taken off again (50 became 45), and later changes were kept',
    ]);
  });
});

describe('rowNames', () => {
  const nameOf = (cells: Record<string, string>): string | undefined =>
    rowNames([{ table: 't', pk: pk(1), before: null, after: cells }])('t', pk(1));

  it('uses the first column that usually holds a name', () => {
    expect(nameOf({ email: '"a@example.test"', name: '"Asha"' })).toBe('Asha');
    expect(nameOf({ email: '"a@example.test"', name: 'null' })).toBe('a@example.test');
  });

  it('leaves out what is not a short text', () => {
    expect(nameOf({ quantity: '3' })).toBeUndefined();
    expect(nameOf({ name: '7' })).toBeUndefined();
    expect(nameOf({ name: '"  "' })).toBeUndefined();
    expect(nameOf({ name: JSON.stringify('x'.repeat(100)) })).toBe(`${'x'.repeat(60)}…`);
  });

  it('finds a row whose key is written differently', () => {
    const find = rowNames([
      { table: 't', pk: '{"id": 1.0}', before: { name: '"A"' }, after: null },
    ]);
    expect(find('t', '{"id": 1}')).toBe('A');
    expect(find('other', '{"id": 1}')).toBeUndefined();
  });
});
