import { apply, plan } from '@unwind/core';
import type pg from 'pg';
import { loadSnapshot } from '../../packages/core/src/loader.js';
import { planUndo } from '../../packages/core/src/planner/plan.js';
import { inTransaction } from '../../packages/core/src/transaction.js';
import { act } from '../support/actions.js';
import { median } from './numbers.js';
import { CUSTOMERS } from './writes.js';

const ROUNDS = 3;

export interface UndoResult {
  /** Products that got a wrong price. */
  products: number;
  /** Orders that copied it. */
  orders: number;
  /** Milliseconds. */
  read: number;
  plan: number;
  apply: number;
  /** The longest that a sale of one of the products took meanwhile. */
  wait: number;
}

/** A wrong price for many products, copied by twice as many orders. The undo corrects them all. */
export async function measureUndo(pool: pg.Pool, products: number): Promise<UndoResult> {
  const orders = 2 * products;
  const times = {
    read: [] as number[],
    plan: [] as number[],
    apply: [] as number[],
    wait: [] as number[],
  };
  for (let round = 0; round < ROUNDS; round++) {
    const right = await prices(pool, products);
    const mistake = await act(
      pool,
      'rahul',
      'Wrong price',
      `update products set price = 1 where id <= ${products}`,
    );
    await act(
      pool,
      'shop',
      'Orders',
      `insert into orders (customer_id, product_id, unit_price)
       select 1 + n % ${CUSTOMERS}, p.id, p.price
       from generate_series(1, ${orders}) n join products p on p.id = 1 + n % ${products}`,
    );
    await pool.query('analyze');

    const start = performance.now();
    const snapshot = await inTransaction(
      pool,
      (tx) => loadSnapshot(tx, mistake),
      'isolation level repeatable read read only',
    );
    const loaded = performance.now();
    const { groups, summary } = planUndo(snapshot);
    const planned = performance.now();
    times.read.push(loaded - start);
    times.plan.push(planned - loaded);
    if (summary.writes !== products || summary.asks !== orders) {
      throw new Error(`Unexpected plan: ${JSON.stringify(summary)}`);
    }

    const approved = await plan(pool, mistake);
    const answers = Object.fromEntries(groups.map(({ id }) => [id, 'restore' as const]));
    const shop = keepSelling(pool, products);
    const began = performance.now();
    const result = await apply(pool, mistake, approved, { answers });
    times.apply.push(performance.now() - began);
    times.wait.push(await shop.close());
    if (result.status !== 'applied' || result.written.length !== products + orders) {
      throw new Error(`The undo ended as ${result.status}`);
    }
    if ((await prices(pool, products)) !== right) {
      throw new Error('The undo did not bring the prices back');
    }
  }
  return {
    products,
    orders,
    read: median(times.read),
    plan: median(times.plan),
    apply: median(times.apply),
    wait: median(times.wait),
  };
}

/** Sells one product after another, until it is closed. Then it gives the longest time of a sale. */
function keepSelling(pool: pg.Pool, products: number): { close: () => Promise<number> } {
  let open = true;
  const sell = async (): Promise<number> => {
    let longest = 0;
    for (let sale = 0; open; sale++) {
      const start = performance.now();
      await pool.query('update products set stock = stock - 1 where id = $1', [
        1 + (sale % products),
      ]);
      longest = Math.max(longest, performance.now() - start);
    }
    return longest;
  };
  const selling = sell();
  return {
    close: () => {
      open = false;
      return selling;
    },
  };
}

async function prices(pool: pg.Pool, products: number): Promise<string> {
  const { rows } = await pool.query<{ all: string }>(
    `select string_agg(price::text, ' ' order by id) as "all" from products where id <= $1`,
    [products],
  );
  return rows[0]?.all ?? '';
}
