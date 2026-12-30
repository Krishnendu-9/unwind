import { apply, plan, type Plan } from '@unwind/core';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act as runSql, outline, placeOrder } from '../support/actions.js';
import {
  waitUntilBlocked,
  waitUntilLocked,
  whileUndoHoldsRows,
  withConnection,
} from '../support/blocking.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

/**
 * Other people use the shop while an undo runs. Each test stops the undo at a chosen moment by
 * locking a row that it needs.
 */

let shop: TestDatabase;
let pool: pg.Pool;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  await pool.query(`
    insert into products (name, category, price, stock) values
      ('Red shoe', 'shoes', 10, 100), ('Blue shoe', 'shoes', 20, 100), ('Hat', 'hats', 5, 100);
    insert into customers (email) values ('asha@example.test'), ('ben@example.test');
  `);
});

afterEach(async () => {
  await shop.drop();
});

const act = (actor: string, label: string, sql: string): Promise<number> =>
  runSql(pool, actor, label, sql);

async function query<T extends pg.QueryResultRow>(sql: string): Promise<T[]> {
  return (await pool.query<T>(sql)).rows;
}

const products = (): Promise<{ price: number; stock: number }[]> =>
  query('select price::float8, stock from products order by id');

describe('work that waits for the undo', () => {
  let mistake: number;
  let approved: Plan;

  beforeEach(async () => {
    mistake = await act('rahul', 'Wrong', 'update products set price = 99, stock = stock - 40');
    approved = await plan(pool, mistake);
  });

  /** Starts `sql` while the undo holds its rows, and lets the undo go on when `sql` waits for it. */
  async function duringUndo(sql: string): Promise<string> {
    const started = await whileUndoHoldsRows(pool, async () => {
      const undo = apply(pool, mistake, approved);
      await waitUntilLocked(pool, 1);
      const work = act('shop', 'Work', sql);
      await waitUntilBlocked(pool);
      return { undo, work };
    });
    const [{ status }] = await Promise.all([started.undo, started.work]);
    return status;
  }

  it('is a sale: both the sale and the undo count', async () => {
    expect(await duringUndo('update products set stock = stock - 7 where id = 1')).toBe('applied');
    expect(await products()).toMatchObject([{ price: 10, stock: 93 }, { stock: 100 }, {}]);
  });

  it('is a new price: the new price stays', async () => {
    expect(await duringUndo('update products set price = 12 where id = 1')).toBe('applied');
    expect(await products()).toMatchObject([{ price: 12, stock: 100 }, { price: 20 }, {}]);
  });

  it('is an order: it is saved with the right price', async () => {
    expect(await duringUndo(placeOrder(1, 1))).toBe('applied');
    expect(await products()).toMatchObject([{ price: 10, stock: 99 }, {}, {}]);
    // Reading doesn't wait for a lock, so this order still read the wrong price. It is reported.
    expect(await query('select unit_price::float8 as price from orders')).toEqual([{ price: 99 }]);
    expect((await plan(pool, mistake)).warnings.map(({ kind }) => kind)).toContain('late_copies');
  });
});

describe('work that was not finished when the undo started', () => {
  /** Leaves `sql` uncommitted, starts the undo, and commits once the undo waits. */
  async function finishDuringUndo(mistake: number, sql: string): Promise<Plan> {
    const approved = await plan(pool, mistake);
    return withConnection(pool, async (other) => {
      await other.query('begin');
      await other.query(sql);
      const undo = apply(pool, mistake, approved);
      await waitUntilBlocked(pool);
      await other.query('commit');
      const result = await undo;
      expect(result.status).toBe('stale');
      return result.plan;
    });
  }

  it('makes the preview out of date if someone saved the same wrong value on purpose', async () => {
    const mistake = await act('rahul', 'Wrong', 'update products set price = 99 where id = 1');
    const next = await finishDuringUndo(mistake, 'update products set price = 99 where id = 1');
    expect(outline(next)).toEqual(['ask changed_later products {"id": 1} price']);
    expect(await products()).toMatchObject([{ price: 99 }, {}, {}]);
  });

  it('makes the preview out of date if an order uses a product that was added by mistake', async () => {
    const mistake = await act(
      'rahul',
      'Add product',
      "insert into products (name, category, price, stock) values ('New', 'x', 1, 5)",
    );
    const next = await finishDuringUndo(
      mistake,
      'insert into orders (customer_id, product_id, unit_price) values (1, 4, 1)',
    );
    expect(outline(next)).toEqual(['ask still_referenced products {"id": 4}']);
    expect(await query('select product_id from orders')).toEqual([{ product_id: 4 }]);
  });

  it('is seen even if the database runs everything as repeatable read', async () => {
    const mistake = await act('rahul', 'Wrong', 'update products set stock = 60 where id = 1');
    const strict = new pg.Pool({
      connectionString: shop.url,
      options: '-c default_transaction_isolation=repeatable\\ read',
    });
    try {
      const approved = await plan(strict, mistake);
      const status = await withConnection(pool, async (other) => {
        await other.query('begin');
        await other.query('update products set stock = stock - 10 where id = 1');
        const undo = apply(strict, mistake, approved);
        await waitUntilBlocked(pool);
        await other.query('commit');
        return (await undo).status;
      });
      expect(status).toBe('applied');
      expect(await products()).toMatchObject([{ stock: 90 }, {}, {}]);
    } finally {
      await strict.end();
    }
  });
});

describe('deadlocks', () => {
  // PostgreSQL looks for a deadlock once, after a connection has waited for a second. So whoever
  // starts to wait last is cancelled, if the other one has waited for longer than that.
  it.each([
    ['soon', 0],
    ['late', 1_300],
  ])('never cancel the work of the app, if it joins %s', async (_name, delay) => {
    const mistake = await act('rahul', 'Wrong', 'update products set stock = stock - 40');
    const approved = await plan(pool, mistake);
    const result = await withConnection(pool, async (app) => {
      await app.query('begin');
      await app.query('update products set stock = stock - 1 where id = 2');
      // The undo takes product 1 and waits for product 2. Then the app wants product 1.
      const undo = apply(pool, mistake, approved);
      await waitUntilBlocked(pool);
      await new Promise((resolve) => setTimeout(resolve, delay));
      await app.query('update products set stock = stock - 1 where id = 1');
      await app.query('commit');
      return undo;
    });
    expect(result.status).toBe('applied');
    expect(await products()).toMatchObject([{ stock: 99 }, { stock: 99 }, { stock: 100 }]);
  });

  it('never cancel the work of the app, even if the undo has to wait twice', async () => {
    const mistake = await act('rahul', 'Wrong', 'update products set stock = stock - 40');
    const approved = await plan(pool, mistake);
    const result = await withConnection(pool, (first) =>
      withConnection(pool, async (app) => {
        await first.query('begin');
        await first.query('select from products where id = 2 for update');
        await app.query('begin');
        await app.query('update products set stock = stock - 1 where id = 3');
        // The undo holds product 1 and waits for product 2. The app waits for product 1.
        const undo = apply(pool, mistake, approved);
        await waitUntilBlocked(pool);
        const work = app.query('update products set stock = stock - 1 where id = 1');
        await waitUntilBlocked(pool, 2);
        await new Promise((resolve) => setTimeout(resolve, 500));
        // Now the undo gets product 2, and waits for product 3, which the app holds.
        await first.query('commit');
        await work;
        await app.query('commit');
        return undo;
      }),
    );
    expect(result.status).toBe('applied');
    expect(await products()).toMatchObject([{ stock: 99 }, { stock: 100 }, { stock: 99 }]);
  });

  // The first customer has waited for the second one for a while when the undo starts. Which moment
  // is the dangerous one depends on how fast the computer is, so several are tried.
  it.each([650, 700, 750, 800, 850, 900, 950])(
    'never cancel work that was already waiting for someone else for %i ms',
    async (delay) => {
      const mistake = await act('rahul', 'Wrong', 'update products set stock = stock - 40');
      const approved = await plan(pool, mistake);
      const result = await withConnection(pool, (first) =>
        withConnection(pool, async (second) => {
          await first.query('begin');
          await first.query('update products set stock = stock - 1 where id = 3');
          await second.query('begin');
          await second.query('update customers set welcome_sent_at = now() where id = 1');
          const firstWork = first.query(
            'update customers set welcome_sent_at = now() where id = 1',
          );
          await waitUntilBlocked(pool);
          await sleep(delay);
          // The undo needs product 3, which the first customer holds. The second needs product 1.
          const undo = apply(pool, mistake, approved);
          await waitUntilBlocked(pool, 2);
          const work = Promise.all([
            second
              .query('update products set stock = stock - 1 where id = 1')
              .then(() => second.query('commit')),
            firstWork.then(() => first.query('commit')),
          ]);
          return (await Promise.all([undo, work]))[0];
        }),
      );
      expect(result.status).toBe('applied');
      expect(await products()).toMatchObject([{ stock: 99 }, { stock: 100 }, { stock: 99 }]);
    },
  );

  it('never cancel the work of the app, even if reading takes long and a trigger has to wait', async () => {
    await pool.query(`
      create table total (id int primary key, changes int not null);
      insert into total values (1, 0);
      create function count_change() returns trigger language plpgsql as
        $$ begin update total set changes = changes + 1; return null; end $$;
      create trigger count_change after update on products
        for each statement execute function count_change();
      create or replace function unwind.sees_all_rows(p_oid oid) returns boolean
        language plpgsql as $$ begin
          perform pg_sleep(0.7) where p_oid = 'products'::regclass;
          return true;
        end $$`);
    const mistake = await act('rahul', 'Wrong', 'update products set stock = 60 where id = 1');
    const approved = await plan(pool, mistake);
    const result = await withConnection(pool, async (app) => {
      await app.query('begin');
      await app.query('update total set changes = changes + 1');
      const undo = apply(pool, mistake, approved, { lockTimeoutMs: 60_000 });
      await waitUntilLocked(pool, 1);
      // The app waits for product 1. The undo reads again, and then its trigger needs the total.
      await app.query('update products set stock = stock - 1 where id = 1');
      await app.query('commit');
      return undo;
    });
    expect(result.status).toBe('applied');
    expect(await products()).toMatchObject([{ stock: 99 }, {}, {}]);
  });

  it('do not happen when a value that identifies a row is put back', async () => {
    const mistake = await act(
      'rahul',
      'Wrong email',
      "update customers set email = 'wrong@example.test' where id = 1",
    );
    const approved = await plan(pool, mistake);
    const result = await withConnection(pool, async (app) => {
      await app.query('begin');
      await app.query('insert into orders (customer_id, product_id, unit_price) values (1, 1, 10)');
      const undo = apply(pool, mistake, approved);
      await waitUntilBlocked(pool);
      // The app doesn't have to wait at all.
      await app.query("set local lock_timeout = '200ms'");
      await app.query('update customers set welcome_sent_at = now() where id = 1');
      await app.query('commit');
      return undo;
    });
    expect(result.status).toBe('applied');
    expect(await query('select email from customers where id = 1')).toEqual([
      { email: 'asha@example.test' },
    ]);
  });

  it('do not happen between undos that need the same rows', async () => {
    // The two mistakes touched the rows in opposite order.
    const mistakes: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      const ids = i % 2 === 0 ? [1, 2, 3] : [3, 2, 1];
      mistakes.push(
        await act(
          'rahul',
          `Wrong ${i}`,
          ids.map((id) => `update products set stock = stock - 3 where id = ${id};`).join(''),
        ),
      );
    }
    const plans = await Promise.all(mistakes.map((id) => plan(pool, id)));
    const results = await Promise.all(
      mistakes.map((id, i) =>
        // They take turns, and a busy computer can need longer for ten than the usual 5 seconds.
        apply(pool, id, plans[i] ?? { fingerprint: '', items: [] }, { lockTimeoutMs: 60_000 }),
      ),
    );
    expect(results.map(({ status }) => status)).toEqual(mistakes.map(() => 'applied'));
    expect(await products()).toMatchObject([{ stock: 100 }, { stock: 100 }, { stock: 100 }]);
  });
});

it('tells the second person that a deleted row was already put back', async () => {
  const mistake = await act('rahul', 'Delete customer', 'delete from customers where id = 2');
  const approved = await plan(pool, mistake);
  const results = await withConnection(pool, async (other) => {
    // Holds both undos back until they are about to insert the same row.
    await other.query('begin');
    await other.query(
      `insert into customers (id, email) overriding system value values (2, 'x@example.test')`,
    );
    const undos = [1, 2].map(() => apply(pool, mistake, approved));
    await waitUntilBlocked(pool, 2);
    await other.query('rollback');
    return Promise.all(undos);
  });
  expect(results.map(({ status }) => status).sort()).toEqual(['already_undone', 'applied']);
  expect(await query('select id from customers order by id')).toEqual([{ id: 1 }, { id: 2 }]);
});
