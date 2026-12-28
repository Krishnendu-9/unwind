import { apply, plan, type ApplyResult, type Plan } from '@unwind/core';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act as runSql, outline, placeOrder } from '../support/actions.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

/**
 * The seven hard cases, each from the mistake to the final data. Every case also checks that work
 * done after the mistake is still there.
 */

let shop: TestDatabase;
let pool: pg.Pool;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
});

afterEach(async () => {
  await shop.drop();
});

const act = (actor: string, label: string, sql: string): Promise<number> =>
  runSql(pool, actor, label, sql);

async function query<T extends pg.QueryResultRow>(sql: string): Promise<T[]> {
  const { rows } = await pool.query<T>(sql);
  return rows;
}

async function contents(): Promise<unknown> {
  return query(`select (select jsonb_agg(p order by id) from products p) as products,
    (select jsonb_agg(c order by id) from customers c) as customers,
    (select jsonb_agg(o order by id) from orders o) as orders`);
}

/** Previews, answers and applies, the way a person would. */
async function undo(
  actionId: number,
  answer: (preview: Plan) => Record<string, 'keep' | 'restore'> = () => ({}),
): Promise<ApplyResult> {
  const preview = await plan(pool, actionId);
  return apply(pool, actionId, preview, { actor: 'support', answers: answer(preview) });
}

const restoreAll = ({ groups }: Plan): Record<string, 'restore'> =>
  Object.fromEntries(groups.map(({ id }) => [id, 'restore' as const]));

describe('(a) 400 wrong prices, one set again on purpose, and orders that copied them', () => {
  let mistake: number;

  beforeEach(async () => {
    await query(`
      insert into products (name, category, price, stock)
      select 'Shoe ' || n, 'shoes', n, 100 from generate_series(1, 400) n`);
    await query(`
      insert into customers (email)
      select 'customer' || n || '@example.test' from generate_series(1, 12) n`);
    await act('asha', 'Order before the mistake', placeOrder(1, 5));
    mistake = await act('rahul', 'Change prices', 'update products set price = price * 10');
    await act('priya', 'Set price', 'update products set price = 25 where id = 2');
    await act('priya', 'Edit text', "update products set description = 'Warm' where id = 3");
    for (let customer = 1; customer <= 12; customer += 1) {
      await act('shop', 'Order', placeOrder(customer, 5));
    }
  });

  it('puts back 399 prices and asks two questions, not thirteen', async () => {
    const preview = await plan(pool, mistake);
    expect(preview.summary).toEqual({ writes: 399, asks: 13, notes: 0 });
    expect(preview.groups.map(({ title }) => title)).toEqual([
      '1 product: price was set again later by priya',
      '12 orders copied the wrong value into unit price',
    ]);
  });

  it('keeps the later work if nobody answers', async () => {
    expect(await undo(mistake)).toMatchObject({ status: 'applied', kept: { length: 13 } });
    expect(
      await query('select id, price::float8 from products where price <> id order by id'),
    ).toEqual([{ id: 2, price: 25 }]);
    expect(
      await query('select description, stock from products where id in (3, 5) order by id'),
    ).toEqual([
      { description: 'Warm', stock: 100 },
      { description: '', stock: 87 },
    ]);
    expect(
      await query(
        'select unit_price::float8 as price, count(*)::int from orders group by 1 order by 1',
      ),
    ).toEqual([
      { price: 5, count: 1 },
      { price: 50, count: 12 },
    ]);
  });

  it('corrects the orders, and still keeps the deliberate price, if a person says so', async () => {
    await undo(mistake, ({ groups }) => ({ [groups[1]?.id ?? '']: 'restore' }));
    expect(await query('select distinct unit_price::float8 as price from orders')).toEqual([
      { price: 5 },
    ]);
    expect(await query('select price::float8 from products where id = 2')).toEqual([{ price: 25 }]);
  });
});

it('(b) stock went 100, 60, 50: the undo gives 90, not 100', async () => {
  await query("insert into products (name, category, price, stock) values ('Shoe', 'x', 10, 100)");
  const mistake = await act('rahul', 'Remove stock', 'update products set stock = stock - 40');
  await act('shop', 'Sell 10', 'update products set stock = stock - 10');
  expect(await query('select stock from products')).toEqual([{ stock: 50 }]);

  expect(await undo(mistake)).toMatchObject({ status: 'applied', kept: [] });
  expect(await query('select stock from products')).toEqual([{ stock: 90 }]);
});

it('(c) a deleted customer comes back before their two orders', async () => {
  await query(`
    insert into products (name, category, price, stock) values ('Shoe', 'x', 10, 100);
    insert into customers (email) values ('asha@example.test'), ('ben@example.test')`);
  await act('shop', 'Order', placeOrder(1, 1));
  await act('shop', 'Order', placeOrder(1, 1));
  await act('shop', 'Order', placeOrder(2, 1));
  const before = await contents();
  const mistake = await act('rahul', 'Delete customer', 'delete from customers where id = 1');
  expect(await query('select id from orders')).toEqual([{ id: 3 }]);

  const result = await undo(mistake);
  expect(result).toMatchObject({ status: 'applied', kept: [] });
  expect(await contents()).toEqual(before);
  // The log shows the order in which the rows really came back.
  expect(
    await query(`select table_name as "table", pk from unwind.change c
      join unwind.action a on a.id = c.action_id and a.undoes_action_id is not null order by c.id`),
  ).toEqual([
    { table: 'public.customers', pk: { id: 1 } },
    { table: 'public.orders', pk: { id: 1 } },
    { table: 'public.orders', pk: { id: 2 } },
  ]);
});

it('(d) a deleted customer whose email was reused: asks, and changes nothing', async () => {
  await query(`
    insert into products (name, category, price, stock) values ('Shoe', 'x', 10, 100);
    insert into customers (email) values ('asha@example.test')`);
  await act('shop', 'Order', placeOrder(1, 1));
  const mistake = await act('rahul', 'Delete customer', 'delete from customers where id = 1');
  await act('eve', 'Sign up', "insert into customers (email) values ('asha@example.test')");
  const before = await contents();

  const preview = await plan(pool, mistake);
  expect(outline(preview)).toEqual([
    'ask unique_taken customers {"id": 1}',
    'ask parent_missing orders {"id": 1}',
  ]);
  expect(preview.groups.flatMap(({ options }) => options.map(({ value }) => value))).toEqual([
    'keep',
    'keep',
  ]);
  expect((await undo(mistake)).status).toBe('unchanged');
  expect(await contents()).toEqual(before);

  // Once the other row gives up the email, the same undo works.
  await act('eve', 'Change email', "update customers set email = 'eve@example.test'");
  expect((await undo(mistake)).status).toBe('applied');
  expect(await query('select id, email from customers order by id')).toEqual([
    { id: 1, email: 'asha@example.test' },
    { id: 2, email: 'eve@example.test' },
  ]);
  expect(await query('select customer_id from orders')).toEqual([{ customer_id: 1 }]);
});

it('(e) someone saved the same wrong value on purpose: that counts as their decision', async () => {
  await query(`insert into products (name, category, price) values ('A', 'x', 10), ('B', 'x', 20)`);
  const mistake = await act('rahul', 'Change prices', 'update products set price = 99');
  await act('priya', 'Confirm price', 'update products set price = 99 where id = 1');
  expect(outline(await plan(pool, mistake))).toEqual([
    'restore_value products {"id": 2} price',
    'ask changed_later products {"id": 1} price',
  ]);

  expect((await undo(mistake)).status).toBe('applied');
  expect(await query('select price::float8 from products order by id')).toEqual([
    { price: 99 },
    { price: 20 },
  ]);
});

it('(f) an added product that now has an order: asks, and never deletes the order', async () => {
  await query("insert into customers (email) values ('asha@example.test')");
  const mistake = await act(
    'rahul',
    'Add products',
    "insert into products (name, category, price, stock) values ('A', 'x', 1, 5), ('B', 'x', 1, 5)",
  );
  // Only an order, so that nothing but the reference stands in the way.
  await act(
    'shop',
    'Order',
    'insert into orders (customer_id, product_id, unit_price) values (1, 1, 1)',
  );
  const preview = await plan(pool, mistake);
  expect(outline(preview)).toEqual([
    'delete_row products {"id": 2}',
    'ask still_referenced products {"id": 1}',
  ]);
  await expect(undo(mistake, restoreAll)).rejects.toThrow('The only possible answer is keep');

  expect((await undo(mistake)).status).toBe('applied');
  expect(await query('select id from products')).toEqual([{ id: 1 }]);
  expect(await query('select product_id from orders')).toEqual([{ product_id: 1 }]);
});

describe('(g) a counter that would go below zero', () => {
  let mistake: number;

  beforeEach(async () => {
    await query(`insert into products (name, category, price, stock)
      values ('Sold too many', 'x', 1, 10), ('Fine', 'x', 1, 100)`);
    mistake = await act('rahul', 'Add 40', 'update products set stock = stock + 40');
    await act('shop', 'Sell 30', 'update products set stock = stock - 30');
  });

  it('asks about that row, and leaves it alone by default', async () => {
    expect(outline(await plan(pool, mistake))).toEqual([
      'reverse_delta products {"id": 2} stock',
      'ask below_minimum products {"id": 1} stock',
    ]);
    expect((await undo(mistake)).status).toBe('applied');
    expect(await query('select stock from products order by id')).toEqual([
      { stock: 20 },
      { stock: 70 },
    ]);
  });

  it('goes below zero only if a person says so', async () => {
    expect((await undo(mistake, restoreAll)).status).toBe('applied');
    expect(await query('select stock from products order by id')).toEqual([
      { stock: -20 },
      { stock: 70 },
    ]);
  });
});
