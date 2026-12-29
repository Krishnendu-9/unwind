import { describe, expect, it } from 'vitest';
import type { AskItem, Plan } from './plan-types.js';
import { InvalidAnswersError } from './conflicts.js';
import { without } from './fold.js';
import { planUndo, writesToApply } from './plan.js';
import type { Refusal } from './snapshot.js';
import {
  action,
  change,
  columns,
  foreignKey,
  later,
  pk,
  rule,
  RULES,
  snapshot,
  TABLES,
  type SnapshotInput,
} from './test-support.js';

function planFor(input: SnapshotInput): Plan {
  return planUndo(snapshot(input));
}

function asks(plan: Plan): AskItem[] {
  return plan.items.filter((item): item is AskItem => item.kind === 'ask');
}

/** The plan as short lines: "restore_value products 1 price", "ask changed_later products 1 price". */
function outline(plan: Plan): string[] {
  return plan.items.map((item) => {
    const what = 'reason' in item ? `${item.kind} ${item.reason}` : item.kind;
    const column = 'column' in item ? ` ${item.column}` : '';
    return `${what} ${item.table.replace('public.', '')} ${/\d+/.exec(item.pk)?.[0] ?? ''}${column}`;
  });
}

const shoe = {
  id: '1',
  name: '"Red shoe"',
  description: '""',
  price: '10.00',
  stock: '100',
  updated_at: '"2026-12-01"',
};
const wrongPrice = { ...shoe, price: '100.00' };
const priceMistake = change(1, 'products', shoe, wrongPrice);

describe('a plain value was changed', () => {
  it('goes back if nobody touched it later', () => {
    const plan = planFor({ changes: [priceMistake], rows: { products: [wrongPrice] } });
    expect(plan.items).toEqual([
      {
        id: 'write public.products {"id": 1} price',
        step: 0,
        kind: 'restore_value',
        table: 'public.products',
        pk: pk(1),
        column: 'price',
        from: '100.00',
        to: '10.00',
      },
    ]);
  });

  it('is asked about if someone changed the column later', () => {
    const plan = planFor({
      changes: [priceMistake],
      laterChanges: [later(2, 2, 'products.price', 1)],
      rows: { products: [{ ...shoe, price: '45' }] },
    });
    expect(outline(plan)).toEqual(['ask changed_later products 1 price']);
    expect(asks(plan)[0]).toMatchObject({
      write: { from: '45', to: '10.00' },
      laterBy: [{ actionId: 2, actor: 'priya' }],
    });
    expect(plan.groups[0]?.defaultAnswer).toBe('keep');
  });

  it('is asked about if someone saved the same value on purpose', () => {
    const plan = planFor({
      changes: [priceMistake],
      laterChanges: [later(2, 2, 'products.price', 1)],
      rows: { products: [wrongPrice] },
    });
    expect(outline(plan)).toEqual(['ask changed_later products 1 price']);
  });

  it('goes back even if another column was changed later, and says that change stays', () => {
    const plan = planFor({
      changes: [priceMistake],
      laterChanges: [later(2, 2, 'products.description', 1)],
      rows: { products: [{ ...wrongPrice, description: '"New"' }] },
    });
    expect(outline(plan)).toEqual(['restore_value products 1 price']);
    expect(plan.kept).toMatchObject([{ column: 'description', rows: 1, by: { actor: 'priya' } }]);
  });

  it('is asked about if the value changed and the log does not say how', () => {
    const plan = planFor({
      changes: [priceMistake],
      rows: { products: [{ ...shoe, price: '7' }] },
    });
    expect(outline(plan)).toEqual(['ask changed_unrecorded products 1 price']);
  });

  it('is asked about if a later change gave it the old value again', () => {
    const plan = planFor({
      changes: [priceMistake],
      laterChanges: [later(2, 2, 'products.price', 1)],
      rows: { products: [{ ...shoe, price: '10' }] },
    });
    expect(outline(plan)).toEqual(['ask same_as_before products 1 price']);
    // Both answers would do the same, so there is only one.
    expect(plan.groups[0]?.options.map(({ value }) => value)).toEqual(['keep']);
    expect(plan.groups[0]?.title).toContain('priya');
  });

  it('is asked about if it has the old value again and the log does not say how', () => {
    const plan = planFor({ changes: [priceMistake], rows: { products: [shoe] } });
    expect(outline(plan)).toEqual(['ask changed_unrecorded products 1 price']);
    expect(asks(plan)[0]?.write).toBeNull();
  });

  it('is asked about, with no way to restore it, if a unique value was taken', () => {
    const old = { id: '1', email: '"a@x.test"' };
    const plan = planFor({
      changes: [change(1, 'customers', old, { ...old, email: '"b@x.test"' })],
      rows: { customers: [{ ...old, email: '"b@x.test"' }] },
      found: { 'customers(email)': [pk(9)] },
    });
    expect(outline(plan)).toEqual(['ask unique_taken customers 1 email']);
    expect(plan.groups[0]?.options.map(({ value }) => value)).toEqual(['keep']);
  });

  it('is asked about if the row it pointed to is gone', () => {
    const old = { id: '1', customer_id: '5', product_id: '1', unit_price: '1' };
    const moved = { ...old, customer_id: '6' };
    const plan = planFor({ changes: [change(1, 'orders', old, moved)], rows: { orders: [moved] } });
    expect(outline(plan)).toEqual(['ask parent_missing orders 1 customer_id']);
  });
});

describe('a primary key was changed', () => {
  it('is always asked about', () => {
    const plan = planFor({
      changes: [change(1, 'products', shoe, { ...shoe, id: '50' })],
      rows: { products: [{ ...shoe, id: '50' }] },
    });
    expect(outline(plan)).toEqual(['ask key_changed products 50 id']);
  });

  it('waits until the row that has the old key now has given it back', () => {
    // 1 became 2, and then 7 became 1.
    const [first, second] = [shoe, { ...shoe, id: '7' }];
    const input = {
      changes: [
        change(1, 'products', first, { ...first, id: '2' }),
        change(2, 'products', second, { ...second, id: '1' }),
      ],
      rows: {
        products: [
          { ...first, id: '2' },
          { ...second, id: '1' },
        ],
      },
      found: { 'products(id)': [pk(1)] },
    };
    const ids = asks(planFor(input)).map(({ id }) => id);
    const { writes } = writesToApply(snapshot(input), new Set(ids));
    expect(writes.map((write) => [write.pk, write.step])).toEqual([
      [pk(1), 0],
      [pk(2), 1],
    ]);
  });

  it('can only be left if another row has the old key', () => {
    const plan = planFor({
      changes: [change(1, 'products', shoe, { ...shoe, id: '50' })],
      rows: { products: [{ ...shoe, id: '50' }] },
      found: { 'products(id)': [pk(1)] },
    });
    expect(outline(plan)).toEqual(['ask unique_taken products 50 id']);
    expect(plan.groups[0]?.options.map(({ value }) => value)).toEqual(['keep']);
  });

  it('is left alone if someone else changed the key later', () => {
    const plan = planFor({
      changes: [priceMistake],
      laterChanges: [later(2, 2, 'products.id', 1, { newPk: pk(70) })],
      rows: { products: [] },
    });
    expect(outline(plan)).toEqual(['note key_changed_later products 1']);
  });
});

describe('a counter was changed', () => {
  const sold = { ...shoe, stock: '60' };
  const stockMistake = change(1, 'products', shoe, sold);

  it('is reversed by the difference: 100, 60, then 50 gives 90', () => {
    const plan = planFor({
      changes: [stockMistake],
      laterChanges: [later(2, 2, 'products.stock', 1)],
      rows: { products: [{ ...shoe, stock: '50' }] },
    });
    expect(plan.items).toMatchObject([
      { kind: 'reverse_delta', delta: '-40', from: '50', expectedAfter: '90' },
    ]);
    expect(plan.warnings.map(({ kind }) => kind)).toEqual(['counter_assumption']);
  });

  it('is asked about if it would go below zero', () => {
    const plan = planFor({
      changes: [change(1, 'products', shoe, { ...shoe, stock: '140' })],
      laterChanges: [later(2, 2, 'products.stock', 1)],
      rows: { products: [{ ...shoe, stock: '30' }] },
    });
    expect(outline(plan)).toEqual(['ask below_minimum products 1 stock']);
    expect(asks(plan)[0]?.write).toMatchObject({ expectedAfter: '-10' });
  });

  it.each([
    ['5', 'ask below_minimum products 1 stock'],
    ['-20', 'reverse_delta products 1 stock'],
  ])('respects a minimum of %s', (minValue, expected) => {
    const plan = planFor({
      changes: [change(1, 'products', shoe, { ...shoe, stock: '140' })],
      laterChanges: [later(2, 2, 'products.stock', 1)],
      rows: { products: [{ ...shoe, stock: '30' }] },
      rules: [rule('counter', 'products.stock', { minValue })],
    });
    expect(outline(plan)).toEqual([expected]);
  });

  it('is asked about if it is empty', () => {
    const plan = planFor({
      changes: [change(1, 'products', shoe, { ...shoe, stock: 'null' })],
      rows: { products: [{ ...shoe, stock: 'null' }] },
    });
    expect(outline(plan)).toEqual(['ask not_a_number products 1 stock']);
  });

  it('can only be noted if the row was deleted later', () => {
    const plan = planFor({
      changes: [stockMistake],
      laterChanges: [later(2, 2, 'products', 1, { op: 'D' })],
    });
    expect(outline(plan)).toEqual(['note deleted_later products 1']);
  });
});

describe('a value that others copied was changed', () => {
  const order = { id: '7', customer_id: '1', product_id: '1' };
  const copy = {
    table: 'public.orders',
    pk: pk(7),
    column: 'unit_price',
    firstWriteId: 5,
    lastWriteId: 5,
    source: { table: 'public.products', pk: pk(1), column: 'price', since: 1 },
  };

  it('asks about copies of the wrong value, as one group', () => {
    const plan = planFor({
      changes: [priceMistake],
      copies: [copy, { ...copy, pk: pk(8) }],
      rows: {
        products: [wrongPrice],
        orders: [
          { ...order, unit_price: '100.00' },
          { ...order, id: '8', unit_price: '100' },
        ],
      },
    });
    expect(outline(plan)).toEqual([
      'restore_value products 1 price',
      'ask copied_value orders 7 unit_price',
      'ask copied_value orders 8 unit_price',
    ]);
    expect(plan.groups).toHaveLength(1);
    expect(asks(plan)[0]?.write).toMatchObject({ to: '10.00' });
  });

  it('also asks about a copy taken after the wrong value was raised by 10%', () => {
    const plan = planFor({
      changes: [priceMistake],
      laterChanges: [later(3, 2, 'products.price', 1)],
      copies: [copy],
      rows: {
        products: [{ ...shoe, price: '110.00' }],
        orders: [{ ...order, unit_price: '110.00' }],
      },
    });
    expect(outline(plan)).toEqual([
      'ask changed_later products 1 price',
      'ask copied_after_change orders 7 unit_price',
    ]);
  });

  it('ignores a copy of the old value, taken just before the mistake was saved', () => {
    const plan = planFor({
      changes: [priceMistake],
      copies: [copy],
      rows: { products: [wrongPrice], orders: [{ ...order, unit_price: '10.00' }] },
    });
    expect(outline(plan)).toEqual(['restore_value products 1 price']);
  });

  it('asks about a copy that matches the old value after the original was changed again', () => {
    const plan = planFor({
      changes: [priceMistake],
      laterChanges: [later(3, 2, 'products.price', 1)],
      copies: [copy],
      rows: { products: [{ ...shoe }], orders: [{ ...order, unit_price: '10.00' }] },
    });
    expect(outline(plan)).toEqual([
      'ask same_as_before products 1 price',
      'ask copy_same_as_before orders 7 unit_price',
    ]);
  });

  it('asks about a copy that was itself changed again and now matches the old value', () => {
    const plan = planFor({
      changes: [priceMistake],
      copies: [{ ...copy, lastWriteId: 6 }],
      rows: { products: [wrongPrice], orders: [{ ...order, unit_price: '10.00' }] },
    });
    expect(outline(plan)).toEqual([
      'restore_value products 1 price',
      'ask copy_same_as_before orders 7 unit_price',
    ]);
  });

  it('follows a copy of a copy', () => {
    const plan = planFor({
      changes: [priceMistake],
      copies: [
        copy,
        {
          ...copy,
          table: 'public.invoices',
          pk: pk(3),
          column: 'amount',
          firstWriteId: 9,
          lastWriteId: 9,
          source: { table: 'public.orders', pk: pk(7), column: 'unit_price', since: 5 },
        },
      ],
      rows: {
        products: [wrongPrice],
        orders: [{ ...order, unit_price: '100.00' }],
        invoices: [{ id: '3', amount: '100.00' }],
      },
    });
    expect(outline(plan)).toContain('ask copied_value invoices 3 amount');
  });
});

describe('a row was deleted', () => {
  const customer = { id: '1', email: '"asha@x.test"', welcome_sent_at: 'null' };
  const order = (id: string) => ({ id, customer_id: '1', product_id: '1', unit_price: '10' });
  // The children come first here, to show that the order of the log does not matter.
  const cascade = [
    change(1, 'orders', order('1'), null),
    change(2, 'orders', order('2'), null),
    change(3, 'customers', customer, null),
  ];

  it('is put back, parents before children', () => {
    const plan = planFor({ changes: cascade, found: { 'products(id)': [pk(1)] } });
    expect(outline(plan)).toEqual([
      'reinsert_row customers 1',
      'reinsert_row orders 1',
      'reinsert_row orders 2',
    ]);
  });

  it('is asked about if a unique value was reused, and so is everything that needs it', () => {
    const plan = planFor({
      changes: cascade,
      found: { 'products(id)': [pk(1)], 'customers(email)': [pk(9)] },
    });
    expect(outline(plan)).toEqual([
      'ask parent_missing orders 1',
      'ask parent_missing orders 2',
      'ask unique_taken customers 1',
    ]);
    expect(plan.summary.writes).toBe(0);
  });

  it('is asked about if the key was taken by a new row', () => {
    const plan = planFor({
      changes: [change(1, 'customers', customer, null)],
      laterChanges: [later(2, 2, 'customers', 1, { op: 'I' })],
      rows: { customers: [{ ...customer, email: '"new@x.test"' }] },
    });
    expect(outline(plan)).toEqual(['ask key_taken customers 1']);
  });

  it('is asked about if someone created and deleted it again later', () => {
    const plan = planFor({
      changes: [change(1, 'customers', customer, null)],
      laterChanges: [
        later(2, 2, 'customers', 1, { op: 'I' }),
        later(3, 3, 'customers', 1, { op: 'D' }),
      ],
    });
    expect(outline(plan)).toEqual(['ask recreated_later customers 1']);
  });

  it('is only noted if an identical row is already back', () => {
    const plan = planFor({
      changes: [change(1, 'customers', customer, null)],
      rows: { customers: [customer] },
    });
    expect(outline(plan)).toEqual(['note already_back customers 1']);
  });

  it('leaves out generated columns, and restores ignored ones as recorded', () => {
    const full = { ...shoe, search_text: '"red shoe"' };
    const plan = planFor({ changes: [change(1, 'products', full, null)] });
    expect(plan.items).toMatchObject([{ kind: 'reinsert_row', row: shoe }]);
    expect(plan.items[0]).not.toHaveProperty('row.search_text');
  });

  it('warns about child tables that are not tracked', () => {
    const plan = planFor({
      changes: [change(1, 'customers', customer, null)],
      tables: {
        notes: {
          ...TABLES.orders,
          name: 'public.notes',
          schemaVersion: null,
          foreignKeys: [foreignKey('customer_id', 'customers', { onDelete: 'delete' })],
        },
      },
    });
    expect(plan.warnings.map(({ kind }) => kind)).toEqual(['unrecorded_children']);
  });
});

describe('rows that point at each other', () => {
  const team = { id: '1', leader_id: '1' };
  const person = { id: '1', team_id: '1' };
  const tables = (deferrable: boolean) => ({
    teams: {
      ...TABLES.products,
      name: 'public.teams',
      columns: columns('id', 'leader_id'),
      foreignKeys: [foreignKey('leader_id', 'people', { deferrable })],
    },
    people: {
      ...TABLES.products,
      name: 'public.people',
      columns: columns('id', 'team_id'),
      foreignKeys: [foreignKey('team_id', 'teams')],
    },
  });
  const changes = [change(1, 'teams', team, null), change(2, 'people', person, null)];

  it('are asked about if the constraints cannot wait', () => {
    const plan = planFor({ changes, tables: tables(false) });
    expect(outline(plan)).toEqual(['ask cycle teams 1', 'ask cycle people 1']);
  });

  it('are put back with deferred checks if one of them can wait', () => {
    const plan = planFor({ changes, tables: tables(true) });
    expect(outline(plan)).toEqual(['reinsert_row teams 1', 'reinsert_row people 1']);
    expect(plan.deferConstraints).toBe(true);
  });
});

describe('a row was inserted', () => {
  const inserted = change(1, 'products', null, shoe);

  it('is removed if nobody changed or used it', () => {
    const plan = planFor({ changes: [inserted], rows: { products: [shoe] } });
    expect(outline(plan)).toEqual(['delete_row products 1']);
  });

  it('is asked about if someone changed it', () => {
    const plan = planFor({
      changes: [inserted],
      laterChanges: [later(2, 2, 'products.name', 1)],
      rows: { products: [{ ...shoe, name: '"Boot"' }] },
    });
    expect(outline(plan)).toEqual(['ask changed_after_insert products 1']);
  });

  it('is removed if only an ignored column changed', () => {
    const plan = planFor({
      changes: [inserted],
      laterChanges: [later(2, 2, 'products.updated_at', 1)],
      rows: { products: [{ ...shoe, updated_at: '"2026-12-28"' }] },
    });
    expect(outline(plan)).toEqual(['delete_row products 1']);
  });

  it('is asked about, with no way to remove it, if other rows point at it', () => {
    const plan = planFor({
      changes: [inserted],
      rows: { products: [shoe] },
      found: { 'orders(product_id)': [pk(7)] },
    });
    expect(outline(plan)).toEqual(['ask still_referenced products 1']);
    expect(asks(plan)[0]?.write).toBeNull();
  });

  it('is only noted if it was already deleted', () => {
    const plan = planFor({
      changes: [inserted],
      laterChanges: [later(2, 2, 'products', 1, { op: 'D' })],
    });
    expect(outline(plan)).toEqual(['note already_deleted products 1']);
  });

  it('is removed only after the rows that were moved to it have been moved back', () => {
    const old = { id: '7', customer_id: '1', product_id: '2', unit_price: '1' };
    const moved = { ...old, product_id: '1' };
    const plan = planFor({
      changes: [inserted, change(2, 'orders', old, moved)],
      rows: { products: [shoe], orders: [moved] },
      found: { 'orders(product_id)': [pk(7)], 'products(id)': [pk(2)] },
    });
    expect(outline(plan)).toEqual(['restore_value orders 7 product_id', 'delete_row products 1']);
  });
});

describe('unique values that move between rows of the same action', () => {
  const customer = (id: string, email: string) => ({ id, email: `"${email}"` });

  it('removes the new holder before putting the old one back', () => {
    const plan = planFor({
      changes: [
        change(1, 'customers', customer('1', 'a'), null),
        change(2, 'customers', null, customer('2', 'a')),
      ],
      rows: { customers: [customer('2', 'a')] },
      found: { 'customers(email)': [pk(2)] },
    });
    expect(outline(plan)).toEqual(['delete_row customers 2', 'reinsert_row customers 1']);
  });
});

describe('rules for special columns', () => {
  it('never restores an ignored column', () => {
    const after = { ...wrongPrice, updated_at: '"2026-12-28"' };
    const plan = planFor({
      changes: [change(1, 'products', shoe, after)],
      laterChanges: [later(2, 2, 'products.updated_at', 1)],
      rows: { products: [{ ...after, updated_at: '"2026-12-29"' }] },
    });
    expect(outline(plan)).toEqual(['restore_value products 1 price']);
    expect(plan.kept).toEqual([]);
  });

  it('never restores a generated column', () => {
    const before = { ...shoe, search_text: '"red"' };
    const after = { ...shoe, name: '"Blue"', search_text: '"blue"' };
    const plan = planFor({
      changes: [change(1, 'products', before, after)],
      rows: { products: [after] },
    });
    expect(outline(plan)).toEqual(['restore_value products 1 name']);
  });

  it('warns about an external column and leaves it alone', () => {
    const before = { id: '1', email: '"a"', welcome_sent_at: 'null' };
    const after = { ...before, welcome_sent_at: '"2026-12-28"' };
    const plan = planFor({
      changes: [change(1, 'customers', before, after)],
      rows: { customers: [after] },
    });
    expect(plan.items).toEqual([]);
    expect(plan.warnings).toMatchObject([
      {
        kind: 'external',
        message: expect.stringContaining('customers.welcome_sent_at') as string,
      },
    ]);
  });
});

describe('when the log may have gaps', () => {
  it('asks about everything if the table was altered since', () => {
    const products = { ...TABLES.products, schemaVersion: 2 };
    const plan = planFor({
      changes: [priceMistake],
      tables: { products },
      rows: { products: [wrongPrice] },
      events: [{ kind: 'ddl', table: 'public.products', detail: 'ALTER TABLE' }],
    });
    expect(outline(plan)).toEqual(['ask schema_changed products 1 price']);
    expect(plan.warnings.map(({ kind }) => kind)).toContain('uncovered_event');
  });

  it('asks if a schema change was only noticed by comparing layouts', () => {
    const products = { ...TABLES.products, drift: 'its columns changed' };
    const plan = planFor({
      changes: [priceMistake],
      tables: { products },
      rows: { products: [wrongPrice] },
    });
    expect(outline(plan)).toEqual(['ask schema_changed products 1 price']);
  });

  it('leaves a table alone if it is no longer tracked', () => {
    const products = { ...TABLES.products, schemaVersion: null };
    const plan = planFor({
      changes: [priceMistake],
      tables: { products },
      rows: { products: [wrongPrice] },
    });
    expect(outline(plan)).toEqual(['note not_tracked products 1']);
  });

  it('leaves a row alone if its logged changes do not fit together', () => {
    const plan = planFor({
      changes: [
        priceMistake,
        change(2, 'products', { ...shoe, price: '5' }, { ...shoe, price: '6' }),
      ],
      rows: { products: [{ ...shoe, price: '6' }] },
    });
    expect(outline(plan)).toEqual(['note unclear_history products 1']);
  });

  it('does not forget that after two rows exchanged keys and one of them was deleted', () => {
    const [first, second] = [shoe, { ...shoe, id: '2', name: '"Blue hat"' }];
    const plan = planFor({
      changes: [
        change(1, 'products', first, { ...first, id: '2' }),
        change(2, 'products', second, { ...second, id: '1' }),
        // This is the shoe. It never was number 2 before the action.
        change(3, 'products', { ...first, id: '2' }, null),
      ],
      rows: { products: [{ ...second, id: '1' }] },
    });
    expect(outline(plan)).toEqual([
      'note unclear_history products 1',
      'note unclear_history products 2',
    ]);
  });
});

describe('several changes to one row in the same action', () => {
  it('are folded from the first old value to the last new value', () => {
    const plan = planFor({
      changes: [priceMistake, change(2, 'products', wrongPrice, { ...shoe, price: '200' })],
      rows: { products: [{ ...shoe, price: '200' }] },
    });
    expect(plan.items).toMatchObject([{ kind: 'restore_value', from: '200', to: '10.00' }]);
  });

  it('cancel out if the row ends as it began, or was added and removed', () => {
    const plan = planFor({
      changes: [
        priceMistake,
        change(2, 'products', wrongPrice, shoe),
        change(3, 'customers', null, { id: '5', email: '"t"' }),
        change(4, 'customers', { id: '5', email: '"t"' }, null),
      ],
      rows: { products: [shoe] },
    });
    expect(plan.items).toEqual([]);
  });
});

describe('questions and warnings', () => {
  it('groups by who changed the value later', () => {
    const wrong = (id: number) => ({ ...wrongPrice, id: String(id) });
    const plan = planFor({
      changes: [1, 2, 3].map((id) =>
        change(id, 'products', { ...shoe, id: String(id) }, wrong(id)),
      ),
      laterChanges: [
        later(11, 2, 'products.price', 1),
        later(12, 2, 'products.price', 2),
        later(13, 4, 'products.price', 3),
      ],
      rows: { products: [1, 2, 3].map(wrong) },
    });
    expect(plan.groups.map(({ title }) => title)).toEqual([
      '2 products: price was set again later by priya',
      '1 product: price was set again later by someone unknown',
    ]);
  });

  it('lists only app triggers that this undo would fire', () => {
    const triggers = [
      { name: 'notify', events: ['U'] as const },
      { name: 'on_new', events: ['I'] as const },
    ];
    const plan = planFor({
      changes: [priceMistake],
      tables: { products: { ...TABLES.products, triggers } },
      rows: { products: [wrongPrice] },
    });
    expect(plan.warnings.map(({ message }) => message)).toEqual([
      "These app triggers will run during the undo: notify (on products). Check they're safe.",
    ]);
  });

  it('says whose code nobody has approved, and makes a preview from before out of date', () => {
    const one = { name: 'function public.touch()', owner: 'mallory', onRead: false };
    const input = (
      foreignCode: (typeof one)[],
      table: 'products' | 'customers',
    ): SnapshotInput => ({
      changes: [priceMistake],
      tables: { [table]: { ...TABLES[table], foreignCode } },
      rows: { products: [wrongPrice] },
    });
    const plan = planFor(input([one], 'products'));
    expect(plan.warnings.map(({ kind }) => kind)).toEqual(['untrusted_code']);
    expect(plan.warnings[0]?.message).toContain('code of mallory');
    expect(plan.fingerprint).not.toBe(planFor(input([], 'products')).fingerprint);
    // This undo doesn't write to customers.
    expect(planFor(input([one], 'customers')).warnings).toEqual([]);
  });

  it('warns about columns that no rule mentions, and about rules that no longer fit', () => {
    const plan = planFor({
      changes: [priceMistake],
      rows: { products: [wrongPrice] },
      rules: [rule('counter', 'products.gone')],
    });
    expect(plan.warnings.map(({ kind }) => kind)).toEqual(['broken_rule', 'no_rules']);
  });
});

describe('fingerprint', () => {
  const sold = { ...wrongPrice, stock: '60' };
  const mistake = { changes: [change(1, 'products', shoe, sold)], rules: RULES };
  const print = (row: typeof shoe, more: SnapshotInput = {}) =>
    planFor({ ...mistake, rows: { products: [row] }, ...more }).fingerprint;

  it('is the same for the same snapshot', () => {
    expect(print(sold)).toBe(print({ ...sold }));
  });

  it('changes when a decision changes', () => {
    const laterChanges = [later(2, 2, 'products.price', 1)];
    expect(print(sold, { laterChanges })).not.toBe(print(sold));
    expect(print({ ...sold, price: '45' }, { laterChanges })).not.toBe(
      print(sold, { laterChanges }),
    );
  });

  it('stays the same when a counter moves on, because the difference still applies', () => {
    const laterChanges = [later(2, 2, 'products.stock', 1)];
    expect(print({ ...sold, stock: '50' }, { laterChanges })).toBe(print(sold));
  });

  it('plans 20,000 dependent rows without slowing to a crawl', () => {
    const ids = Array.from({ length: 10_000 }, (_, i) => String(i + 1));
    const orders = ids.map((id, i) =>
      change(i + 1, 'orders', { id, customer_id: id, product_id: '1', unit_price: '1' }, null),
    );
    const customers = ids.map((id, i) =>
      change(20_000 + i, 'customers', { id, email: `"${id}"` }, null),
    );
    const input = snapshot({
      action: action(1, 'rahul'),
      changes: [...orders, ...customers],
      found: { 'products(id)': [pk(1)] },
    });
    expect(planUndo(input).summary.writes).toBe(20_000);
  }, 20_000);
});

describe('a row that depends on a question', () => {
  const customer = { id: '1', email: '"asha@x.test"', welcome_sent_at: 'null' };
  const order = { id: '7', customer_id: '1', product_id: '1', unit_price: '10' };
  const input: SnapshotInput = {
    changes: [change(1, 'customers', customer, null), change(2, 'orders', order, null)],
    laterChanges: [
      later(3, 2, 'customers', 1, { op: 'I' }),
      later(4, 2, 'customers', 1, { op: 'D' }),
    ],
    found: { 'products(id)': [pk(1)] },
  };
  const customerAsk = 'ask public.customers {"id": 1}';
  const orderAsk = 'ask public.orders {"id": 7}';

  it('is asked about too, and can still be restored', () => {
    const plan = planFor(input);
    expect(outline(plan)).toEqual([
      'ask recreated_later customers 1',
      'ask needs_other_answer orders 7',
    ]);
    expect(asks(plan).every(({ write }) => write !== null)).toBe(true);
  });

  it('is restored after the row it needs', () => {
    const { writes } = writesToApply(snapshot(input), new Set([orderAsk, customerAsk]));
    expect(writes.map(({ kind, table, step }) => [kind, table, step])).toEqual([
      ['reinsert_row', 'public.customers', 0],
      ['reinsert_row', 'public.orders', 1],
    ]);
  });

  it('cannot be restored alone', () => {
    expect(() => writesToApply(snapshot(input), new Set([orderAsk]))).toThrow(InvalidAnswersError);
    expect(writesToApply(snapshot(input), new Set([customerAsk])).writes).toHaveLength(1);
  });
});

describe('a value that is not in the log', () => {
  const visible = without(shoe, ['description']);
  const secret = { unrecorded: ['description'], unrecordedChanges: ['description'] };

  it('is asked about if the action changed it, and the rest goes back', () => {
    const plan = planFor({
      changes: [{ ...change(1, 'products', visible, { ...visible, price: '99' }), ...secret }],
      laterChanges: [later(2, 2, 'products.description', 1)],
      rows: { products: [{ ...shoe, price: '99' }] },
    });
    expect(outline(plan)).toEqual([
      'restore_value products 1 price',
      'ask not_recorded products 1 description',
    ]);
    expect(asks(plan)[0]).toMatchObject({ write: null, laterBy: [{ actor: 'priya' }] });
    expect(plan.kept).toEqual([]);
  });

  it('is not mentioned if the action left it alone, or if a rule says to ignore it', () => {
    const wrong = change(1, 'products', visible, { ...visible, price: '99' });
    const rows = { products: [{ ...shoe, price: '99' }] };
    const untouched = { ...wrong, unrecorded: ['description'] };
    expect(outline(planFor({ changes: [untouched], rows }))).toEqual([
      'restore_value products 1 price',
    ]);
    const ignored = planFor({
      changes: [{ ...wrong, ...secret }],
      rules: [...RULES, rule('ignore', 'products.description')],
      rows,
    });
    expect(outline(ignored)).toEqual(['restore_value products 1 price']);
  });

  it('may be missing from only some of the changes to a row', () => {
    const plan = planFor({
      changes: [
        change(1, 'products', shoe, { ...shoe, description: '"A"' }),
        { ...change(2, 'products', visible, { ...visible, price: '99' }), ...secret },
      ],
      rows: { products: [{ ...shoe, price: '99' }] },
    });
    expect(outline(plan)).toEqual([
      'restore_value products 1 price',
      'ask not_recorded products 1 description',
    ]);
  });

  it('does not make a row that is already back look different', () => {
    const gone = { ...change(1, 'products', visible, null), unrecorded: ['description'] };
    expect(outline(planFor({ changes: [gone], rows: { products: [shoe] } }))).toEqual([
      'note already_back products 1',
    ]);
  });
});

describe('attempts that were refused later', () => {
  const at = '2026-12-28T12:00:00Z';
  const refusal = (label: string, reason: string | null = null): Refusal => ({
    label,
    reason,
    actor: 'shop',
    at,
  });
  const base = { changes: [priceMistake], rows: { products: [shoe] } };
  const warn = (refusals: Refusal[]): string | undefined =>
    planFor({ ...base, refusals }).warnings.find(({ kind }) => kind === 'refused')?.message;

  it('are counted, the most frequent first, and the rest is only numbered', () => {
    expect(warn([])).toBeUndefined();
    expect(warn([refusal('Order', 'no stock')])).toContain(
      '1 attempt involving the same rows was refused later, and this action may be the reason: Order (no stock).',
    );
    expect(warn(['A', 'B', 'C', 'C', 'D', 'E'].map((label) => refusal(label)))).toContain(
      '6 attempts involving the same rows were refused later, and this action may be the reason: C, 2 times; A; B; and 2 more.',
    );
  });

  it('may be incomplete, which is said even if none is known', () => {
    const { warnings, fingerprint } = planFor({ ...base, refusalsMissing: true });
    expect(warnings).toEqual([
      ...planFor(base).warnings,
      {
        kind: 'refused',
        message:
          'Some reports were not kept, because the app reported too many refusals at that time. More attempts may have been refused because of this action.',
      },
    ]);
    expect(fingerprint).toBe(planFor(base).fingerprint);
  });

  it('do not change the fingerprint', () => {
    expect(planFor({ ...base, refusals: [refusal('Order')] }).fingerprint).toBe(
      planFor(base).fingerprint,
    );
  });
});

describe('an action that was already undone', () => {
  it.each([
    [[5], 'already undone by action 5'],
    [[5, 6], 'To undo it again, undo action 6'],
    [[5, 6, 7], 'already undone by action 7'],
  ])('after undos %j says what to do', (chain, message) => {
    const plan = planFor({
      changes: [priceMistake],
      rows: { products: [shoe] },
      undone: { chain, plannedItems: [] },
    });
    expect(plan.items).toEqual([]);
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]?.message).toContain(message);
  });
});
