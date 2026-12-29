import { readFile } from 'node:fs/promises';
import { apply, describePlan, doctor, HiddenRowsError, plan } from '@unwind/core';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, outline } from '../support/actions.js';
import type { TestDatabase } from '../support/database.js';
import { connectAs, createDemoShop } from '../support/demo.js';

/** With row-level security, a row that the database user may not see looks like a deleted one. */

let shop: TestDatabase;
let pool: pg.Pool;
let operator: pg.Pool;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  await pool.query(await readFile('demo/roles.sql', 'utf8'));
  operator = connectAs(shop, 'unwind_web');
  await pool.query(`
    insert into products (name, category, price, stock) values
      ('Red shoe', 'shoes', 10, 100), ('Hat', 'hats', 5, 100);
    insert into customers (email) values ('asha@example.test')`);
});

afterEach(async () => {
  await operator.end();
  await shop.drop();
});

const wrongPrice = (): Promise<number> =>
  act(pool, 'rahul', 'Wrong', 'update products set price = 99');

describe('row-level security', () => {
  it.each([
    ['no policy', ''],
    [
      'a policy for some rows',
      "create policy hats on products to unwind_web using (category = 'hats')",
    ],
    [
      'a policy that only allows reading',
      'create policy reading on products for select to unwind_web using (true)',
    ],
    ['a policy for someone else', 'create policy other on products to shop_app using (true)'],
    [
      'a policy that takes rows away again',
      `create policy everything on products to unwind_web using (true);
       create policy less on products as restrictive to unwind_web using (category = 'hats')`,
    ],
  ])('stops the preview instead of calling hidden rows deleted: %s', async (_what, policy) => {
    const id = await wrongPrice();
    const approved = await plan(pool, id);
    await pool.query(`alter table products enable row level security; ${policy}`);
    await expect(plan(operator, id)).rejects.toThrow(HiddenRowsError);
    await expect(plan(operator, id)).rejects.toThrow('public.products');
    await expect(apply(operator, id, approved)).rejects.toThrow(HiddenRowsError);
    const { rows } = await pool.query('select distinct price::float8 as price from products');
    expect(rows).toEqual([{ price: 99 }]);
  });

  it.each([
    [
      'its policy shows every row',
      'create policy everything on products to unwind_operator using (true)',
    ],
    ['the user is exempt', 'alter role unwind_web bypassrls'],
  ])('is no problem if %s', async (_what, sql) => {
    await pool.query(`alter table products enable row level security; ${sql}`);
    try {
      const id = await wrongPrice();
      expect((await apply(operator, id, await plan(operator, id))).status).toBe('applied');
    } finally {
      await pool.query('alter role unwind_web nobypassrls');
    }
  });

  it('is noticed on a table that only refers to the row', async () => {
    const id = await act(
      pool,
      'rahul',
      'Add',
      "insert into customers (email) values ('ben@example.test')",
    );
    // Deleting the customer would take this order along, and the operator can't see it.
    await pool.query(`
      insert into orders (customer_id, product_id, unit_price) values (2, 1, 10);
      alter table orders enable row level security`);
    await expect(plan(operator, id)).rejects.toThrow('public.orders');
    expect(outline(await plan(pool, id))).toEqual(['ask still_referenced customers {"id": 2}']);
  });

  it('does not matter on a table that the undo does not read', async () => {
    await pool.query('alter table customers enable row level security');
    const id = await wrongPrice();
    const preview = await plan(operator, id);
    expect(preview.summary.writes).toBe(2);
    expect((await describePlan(operator, preview)).changes[0]?.total).toBe(2);
  });

  it('is reported by doctor', async () => {
    await pool.query('alter table products enable row level security');
    const report = await doctor(operator);
    expect(report.healthy).toBe(false);
    expect(report.findings.filter(({ level }) => level === 'problem')).toEqual([
      expect.objectContaining({
        message: expect.stringContaining('public.products') as string,
        advice: expect.stringContaining('using (true)') as string,
      }),
    ]);
    // A superuser sees everything.
    expect((await doctor(pool)).healthy).toBe(true);
  });
});
