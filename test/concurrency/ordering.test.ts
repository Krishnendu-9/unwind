import { plan } from '@unwind/core';
import type pg from 'pg';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { act, outline } from '../support/actions.js';
import { waitUntilBlocked, withConnection } from '../support/blocking.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';
import { findBrokenHistory } from '../support/history.js';

/**
 * Unwind decides what happened later by the order of the log. For one row that is the real order:
 * a writer gets its log number while it holds the row's lock.
 */

let shop: TestDatabase;
let pool: pg.Pool;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  await pool.query(`
    insert into products (name, category, price, stock) values ('A', 'x', 10, 0), ('B', 'x', 20, 0);
    insert into customers (email) values ('asha@example.test')`);
});

afterEach(async () => {
  await shop.drop();
});

it('keeps the changes of one row in order while many people change it', async () => {
  // Each one changes a single row, so that these writers can't deadlock each other.
  const statements = [
    'update products set stock = stock + 1 where id = 1',
    'update products set stock = stock + 1 where id = 2',
    "update products set description = description || 'x' where id = 2",
    // The same key is deleted and used again.
    `delete from customers where id = 5;
     insert into customers (id, email) overriding system value values (5, 'e@example.test')
     on conflict do nothing`,
  ];
  await Promise.all(
    Array.from({ length: 8 }, async (_, worker) => {
      for (let i = 0; i < 60; i += 1) {
        await pool.query(statements[(worker + i) % statements.length] ?? '');
      }
    }),
  );
  const { rows } = await pool.query('select count(*)::int as n from unwind.change where op = $1', [
    'U',
  ]);
  expect(rows).toEqual([{ n: 8 * 15 * 3 }]);
  expect(await findBrokenHistory(pool, 'products')).toEqual([]);
  expect(await findBrokenHistory(pool, 'customers')).toEqual([]);
});

it('goes by who changed the row first, not by who started first', async () => {
  await withConnection(pool, async (early) => {
    await early.query('begin');
    await early.query("update customers set email = 'new@example.test'");
    const mistake = await act(pool, 'rahul', 'Wrong', 'update products set price = 99');
    // This transaction started before the mistake, and its first log entry is older too.
    await early.query('update products set price = 12 where id = 1');
    await early.query('commit');
    expect(outline(await plan(pool, mistake))).toEqual([
      'restore_value products {"id": 2} price',
      'ask changed_later products {"id": 1} price',
    ]);
  });
});

it('sees a change as earlier if the mistake had to wait for it', async () => {
  const mistake = await withConnection(pool, async (other) => {
    await other.query('begin');
    await other.query('update products set price = 12 where id = 1');
    const pending = act(pool, 'rahul', 'Wrong', 'update products set price = price * 10');
    await waitUntilBlocked(pool);
    await other.query('commit');
    return pending;
  });
  const { items } = await plan(pool, mistake);
  expect(items).toMatchObject([
    { kind: 'restore_value', pk: '{"id": 1}', from: '120.00', to: '12.00' },
    { kind: 'restore_value', pk: '{"id": 2}', from: '200.00', to: '20.00' },
  ]);
});

it('is not fooled by an order that read the right price just before the mistake', async () => {
  const save = `insert into orders (customer_id, product_id, unit_price) values (1, 1, $1)`;
  await withConnection(pool, async (app) => {
    await app.query('begin');
    const { rows } = await app.query<{ price: string }>('select price from products where id = 1');
    const mistake = await act(
      pool,
      'rahul',
      'Wrong',
      'update products set price = 99 where id = 1',
    );
    await app.query(save, [rows[0]?.price]);
    await app.query('commit');
    // The order was saved after the mistake, but it holds the right price.
    expect(outline(await plan(pool, mistake))).toEqual(['restore_value products {"id": 1} price']);
  });
});
