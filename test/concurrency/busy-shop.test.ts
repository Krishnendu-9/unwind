import { apply, plan } from '@unwind/core';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { act, placeOrder } from '../support/actions.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';
import { findBrokenHistory } from '../support/history.js';

/**
 * Five people work in the shop while two mistakes are undone. Nobody waits for anybody on purpose,
 * so every run is different. What must hold afterwards doesn't depend on the order.
 */

const ROUNDS = 6;
const WORKERS = 5;
const ACTIONS_PER_WORKER = 40;
const STOCK = 10_000;

let shop: TestDatabase;
let pool: pg.Pool;

beforeAll(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
});

afterAll(async () => {
  await shop.drop();
});

const pick = (n: number): number => 1 + Math.floor(Math.random() * n);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Done {
  sold: number[];
  orders: number;
}

async function work(worker: number, done: Done): Promise<void> {
  for (let i = 0; i < ACTIONS_PER_WORKER; i += 1) {
    const product = pick(4);
    const choice = worker === 0 ? 0 : pick(10);
    const [sql, sold, orders] =
      choice === 0
        ? // One transaction that takes the rows in the opposite order to the undo.
          [
            [4, 3, 2, 1]
              .map((id) => `update products set stock = stock - 1 where id = ${id};`)
              .join(''),
            [1, 2, 3, 4],
            0,
          ]
        : choice <= 4
          ? [`update products set stock = stock - 1 where id = ${product}`, [product], 0]
          : choice === 5
            ? [placeOrder(pick(3), product), [product], 1]
            : choice === 6
              ? [`update products set price = ${pick(90)} where id = ${product}`, [], 0]
              : [`update products set description = 'v${i}' where id = ${product}`, [], 0];
    await act(pool, `worker ${worker}`, 'Work', sql);
    for (const id of sold) {
      done.sold[id - 1] = (done.sold[id - 1] ?? 0) + 1;
    }
    done.orders += orders;
    await sleep(Math.random() * 20);
  }
}

const seen = { applied: 0, stale: 0, gaveUp: 0 };

/** Previews and applies until it works, the way a person would. */
async function undoUntilDone(mistake: number): Promise<void> {
  for (;;) {
    const result = await apply(pool, mistake, await plan(pool, mistake));
    if (result.status === 'applied') {
      seen.applied += 1;
      return;
    }
    if (result.status === 'stale') {
      seen.stale += 1;
    } else if (result.status === 'failed' && result.reason.includes('you can try again')) {
      // The rows stayed busy for five seconds. Nothing was changed.
      seen.gaveUp += 1;
    } else {
      throw new Error(result.status === 'failed' ? result.reason : result.status);
    }
  }
}

it('loses nobody’s work while two undos run in a busy shop', async () => {
  let whileBusy = 0;
  for (let round = 0; round < ROUNDS; round += 1) {
    await pool.query(`
      delete from orders; delete from customers; delete from products;
      delete from unwind.undo_run; delete from unwind.targeted_column; delete from unwind.change;
      delete from unwind.action;
      insert into products (id, name, category, price, stock) overriding system value
        select n, 'Product ' || n, 'x', n, ${STOCK} from generate_series(1, 4) n;
      insert into customers (id, email) overriding system value
        select n, n || '@example.test' from generate_series(1, 3) n`);
    const mistakes = [
      await act(pool, 'rahul', 'Wrong 1', 'update products set price = 99, stock = stock - 40'),
      await act(pool, 'ravi', 'Wrong 2', "update products set stock = stock + 25, name = 'Oops'"),
    ];

    const done: Done = { sold: [0, 0, 0, 0], orders: 0 };
    let working = true;
    const workers = Promise.all(
      Array.from({ length: WORKERS }, (_, worker) => work(worker, done)),
    ).finally(() => {
      working = false;
    });
    const undos = Promise.all(
      mistakes.map(async (mistake) => {
        await sleep(Math.random() * 200);
        await undoUntilDone(mistake);
        whileBusy += working ? 1 : 0;
      }),
    );
    // Fails if any worker got an error, such as a deadlock.
    await Promise.all([workers, undos]);

    // Every sale counts, and both mistakes are gone.
    const { rows: products } = await pool.query<{ stock: number; name: string }>(
      'select stock, name from products order by id',
    );
    expect(products).toEqual(
      done.sold.map((sold, i) => ({ stock: STOCK - sold, name: `Product ${i + 1}` })),
    );
    const { rows: orders } = await pool.query('select count(*)::int as n from orders');
    expect(orders).toEqual([{ n: done.orders }]);

    // An undo may only write over a value that the mistake itself put there.
    const { rows: overwritten } = await pool.query(
      `select u.id, u.pk, col as "column", before.action_id
       from unwind.action a
       join unwind.change u on u.action_id = a.id
       cross join lateral unnest(u.changed_cols) col
       cross join lateral (
         select c.action_id from unwind.change c
         where c.table_name = u.table_name and c.pk = u.pk and c.id < u.id
           and (col = any (c.changed_cols) or exists (
             select from unwind.targeted_column t
             where t.action_id = c.action_id and t.table_name = c.table_name and t.column_name = col))
         order by c.id desc limit 1
       ) before
       where a.undoes_action_id is not null and col <> 'stock'
         and before.action_id <> a.undoes_action_id`,
    );
    expect(overwritten).toEqual([]);
    expect(await findBrokenHistory(pool, 'products')).toEqual([]);
  }
  console.log(`${whileBusy} of ${2 * ROUNDS} undos finished during work: ${JSON.stringify(seen)}`);
  // Otherwise this run proved nothing.
  expect(whileBusy).toBeGreaterThan(0);
});
