import { listActionPage, plan, prune } from '@unwind/core';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fillLog } from '../support/fill-log.js';
import { act, placeOrder } from '../support/actions.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

let shop: TestDatabase;
/** One connection, because PostgreSQL counts what was read for each one. */
let pool: pg.Pool;

beforeAll(async () => {
  shop = await createDemoShop();
  pool = new pg.Pool({ connectionString: shop.url, max: 1 });
  await pool.query(`
    insert into products (name, category, price, stock)
      select 'Shoe ' || n, 'shoes', 10, 100 from generate_series(1, 1000) n`);
  await pool.query(
    "insert into customers (email) select n || '@example.test' from generate_series(1, 100) n",
  );
  await fillLog(pool, { actions: 20_000, items: 4, days: 100 });
});

afterAll(async () => {
  await pool.end();
  await shop.drop();
});

/** How many entries of the log PostgreSQL reads for something, needed or not. */
async function entriesReadBy(work: () => Promise<unknown>): Promise<number> {
  const read = async (): Promise<number> => {
    await pool.query('select pg_stat_force_next_flush()');
    await pool.query('select pg_stat_clear_snapshot()');
    const { rows } = await pool.query<{ n: string }>(
      `select t.seq_tup_read + (
         select sum(i.idx_tup_read) from pg_stat_user_indexes i where i.relid = t.relid) as n
       from pg_stat_user_tables t where t.relid = 'unwind.change'::regclass`,
    );
    return Number(rows[0]?.n);
  };
  const before = await read();
  await work();
  return (await read()) - before;
}

// Times depend on the computer, and these numbers don't.
describe('with many older actions in the log', () => {
  it('only reads what came after the mistake for its preview', async () => {
    const mistake = await act(
      pool,
      'rahul',
      'Wrong',
      'update products set price = 99 where id < 9',
    );
    await act(pool, 'shop', 'Order', placeOrder(1, 1));
    const read = await entriesReadBy(async () => {
      expect((await plan(pool, mistake)).summary).toMatchObject({ writes: 8, asks: 1 });
    });
    expect(read).toBeLessThan(200);
  });

  it('looks back only some way for somebody who may see none of it, and says where to go on', async () => {
    const orders = { limit: 50 };
    const all = await listActionPage(pool, orders);
    expect(all.actions).toHaveLength(50);
    const newest = all.actions[0]?.id ?? 0;
    // Everything touches the products, so nothing is left for this account.
    const access = { tables: ['public.customers'] };
    let page = await listActionPage(pool, orders, access);
    expect(page).toEqual({ actions: [], next: newest + 1 - 20_000 });
    page = await listActionPage(pool, { ...orders, before: page.next ?? 0 }, access);
    // The customers were set up before all of it.
    expect(page.next).toBeNull();
    expect(page.actions).toHaveLength(1);
  });

  it('deletes the oldest part without reading the rest', async () => {
    let changes = 0;
    const read = await entriesReadBy(async () => {
      ({ changes } = await prune(pool, '95 days'));
    });
    // A twentieth of 100,000 entries, and what the shop was set up with.
    expect(changes).toBeGreaterThan(5_000);
    expect(changes).toBeLessThan(7_000);
    // Each one is looked at about nine times, by way of several indexes. PostgreSQL chooses how, so
    // there is some room. This is less than reading all of the log once.
    expect(read).toBeLessThan(15 * changes);
  });
});
