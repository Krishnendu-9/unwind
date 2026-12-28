import { addRule, approveRule, listRules, plan, rejectRule } from '@unwind/core';
import type pg from 'pg';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { act, outline, placeOrder } from '../support/actions.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

let shop: TestDatabase;
let pool: pg.Pool;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
});

afterEach(async () => {
  await shop.drop();
});

async function suggest(values: string): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    `insert into unwind.rule (kind, table_name, column_name, source_table, source_column, status, origin)
     values (${values}, 'suggested', 'ai') returning id::int`,
  );
  return rows[0]?.id ?? 0;
}

it('lists every rule with its status', async () => {
  const id = await suggest("'counter', 'public.orders', 'quantity', null, null");
  const rules = await listRules(pool);
  expect(rules).toHaveLength(5);
  expect(rules.at(-1)).toMatchObject({ id, kind: 'counter', status: 'suggested', origin: 'ai' });
});

it('uses a suggested rule only after it is approved, and no longer once it is rejected', async () => {
  const [, copy] = await listRules(pool);
  await rejectRule(pool, copy?.id ?? 0);
  await pool.query(`insert into products (name, category, price) values ('Shoe', 'x', 10);
    insert into customers (email) values ('asha@example.test')`);
  const mistake = await act(pool, 'rahul', 'Wrong', 'update products set price = 99');
  await act(pool, 'shop', 'Order', placeOrder(1, 1));
  const copies = async (): Promise<number> =>
    outline(await plan(pool, mistake)).filter((line) => line.includes('copied_value')).length;

  const id = await suggest("'copy', 'public.orders', 'unit_price', 'public.products', 'price'");
  expect(await copies()).toBe(0);
  await approveRule(pool, id, { by: 'priya' });
  expect(await copies()).toBe(1);
  expect((await listRules(pool)).at(-1)).toMatchObject({
    status: 'approved',
    approvedBy: 'priya',
    // Worked out from the foreign key, because the suggestion didn't say.
    join: { product_id: 'id' },
  });
  await rejectRule(pool, id);
  expect(await copies()).toBe(0);
});

it('checks a suggestion before approving it', async () => {
  const text = await suggest("'counter', 'public.products', 'name', null, null");
  await expect(approveRule(pool, text)).rejects.toThrow('A counter must be a whole number');
  const missing = await suggest("'ignore', 'public.nonsense', 'name', null, null");
  await expect(approveRule(pool, missing)).rejects.toThrow('There is no table public.nonsense');
  expect((await listRules(pool)).filter(({ status }) => status === 'suggested')).toHaveLength(2);
});

it('refuses an unknown rule, and one that already has that status', async () => {
  await expect(approveRule(pool, 99)).rejects.toThrow('There is no rule 99');
  await expect(rejectRule(pool, 99)).rejects.toThrow('There is no rule 99');
  await expect(approveRule(pool, 1)).rejects.toThrow('Rule 1 is already approved');
  await rejectRule(pool, 1);
  await expect(rejectRule(pool, 1)).rejects.toThrow('Rule 1 is already rejected');
});

it('finds the other column of a join through the foreign key', async () => {
  await pool.query('alter table orders add gift_id int references products (id)');
  await rejectRule(pool, 2);
  const rule = {
    kind: 'copy',
    table: 'orders',
    column: 'unit_price',
    sourceTable: 'products',
    sourceColumn: 'price',
  } as const;
  await expect(addRule(pool, rule)).rejects.toThrow('there are 2 foreign keys');
  await expect(addRule(pool, { ...rule, via: ['quantity'] })).rejects.toThrow(
    'no foreign key from quantity',
  );
  const id = await addRule(pool, { ...rule, via: ['gift_id'] });
  expect((await listRules(pool)).find((found) => found.id === id)?.join).toEqual({ gift_id: 'id' });
});
