import {
  apply,
  describeResult,
  InvalidAnswersError,
  plan,
  renderResult,
  type ApplyResult,
} from '@unwind/core';
import type pg from 'pg';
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

/** For an undo that has to wait for the test. A busy computer can need longer than the usual 5 s. */
const PATIENT = { lockTimeoutMs: 60_000 };

const act = (actor: string, label: string, sql: string): Promise<number> =>
  runSql(pool, actor, label, sql);

/** Every row of the shop, exactly as stored. */
async function contents(): Promise<unknown> {
  const { rows } = await pool.query<{ all: unknown }>(`select jsonb_build_object(
    'products', (select jsonb_agg(p order by id) from products p),
    'customers', (select jsonb_agg(c order by id) from customers c),
    'orders', (select jsonb_agg(o order by id) from orders o)) as all`);
  return rows[0]?.all;
}

async function undo(actionId: number, answers = {}): Promise<ApplyResult> {
  return apply(pool, actionId, await plan(pool, actionId), { actor: 'support', answers });
}

/** Undoes an action and returns the id of the undo, or fails the test. */
async function mustUndo(actionId: number, answers = {}): Promise<number> {
  const result = await undo(actionId, answers);
  expect(result).toMatchObject({ status: 'applied' });
  return result.status === 'applied' ? result.undoActionId : 0;
}

async function runs(): Promise<string[]> {
  const { rows } = await pool.query<{ run: string }>(
    "select target_action_id || ' ' || status as run from unwind.undo_run order by id",
  );
  return rows.map(({ run }) => run);
}

describe('apply', () => {
  it('undoes the wrong-price story and keeps all later work', async () => {
    const mistake = await act(
      'rahul',
      'Change price of shoes',
      "update products set price = price * 10, stock = stock - 40 where category = 'shoes'",
    );
    await act('priya', 'Edit', "update products set price = 25, description = 'New' where id = 2");
    await act('asha', 'Order', placeOrder(1, 1));
    await act('ben', 'Order', placeOrder(2, 1));

    const result = await undo(mistake);
    expect(renderResult(result)).toMatchInlineSnapshot(`
      "Action 2 was undone. This undo is action 6.

      ✅ 1 product: price went back to the old value
      ✅ 2 products: stock was corrected by the difference, and later changes were kept
      ⚠️  Left as it was: 1 product: price was set again later by priya
      ⚠️  Left as it was: 2 orders copied the wrong value into unit price
      "
    `);
    expect(await contents()).toMatchObject({
      products: [
        { id: 1, price: 10, stock: 98 },
        { id: 2, price: 25, stock: 100, description: 'New' },
        { id: 3, price: 5, stock: 100 },
      ],
      orders: [{ unit_price: 100 }, { unit_price: 100 }],
    });
    const { rows } = await pool.query(
      'select label, actor, source, undoes_action_id::int as undoes from unwind.action order by id desc limit 1',
    );
    expect(rows).toEqual([
      {
        label: `Undo of action ${mistake}: Change price of shoes`,
        actor: 'support',
        source: 'unwind',
        undoes: mistake,
      },
    ]);
    expect(await runs()).toEqual([`${mistake} applied`]);
  });

  it('follows the answers, and an answer for one item wins over its group', async () => {
    const mistake = await act(
      'rahul',
      'Wrong price',
      'update products set price = 100 where id = 1',
    );
    await act('asha', 'Order', placeOrder(1, 1));
    await act('ben', 'Order', placeOrder(2, 1));
    const { groups } = await plan(pool, mistake);
    const [group] = groups;
    const result = await undo(mistake, {
      [group?.id ?? '']: 'restore',
      [group?.itemIds[1] ?? '']: 'keep',
    });
    expect(result).toMatchObject({ status: 'applied', kept: [{ pk: '{"id": 2}' }] });
    expect(await contents()).toMatchObject({ orders: [{ unit_price: 10 }, { unit_price: 100 }] });
  });

  it('refuses answers that make no sense, before changing anything', async () => {
    await act('asha', 'Order', placeOrder(1, 1));
    const mistake = await act('rahul', 'Delete customer', 'delete from customers where id = 1');
    await act('eve', 'Sign up', "insert into customers (email) values ('asha@example.test')");
    const before = await contents();
    await expect(undo(mistake, { q9: 'restore' })).rejects.toThrow('no question q9');
    await expect(undo(mistake, { q1: 'maybe' })).rejects.toThrow('must be keep or restore');
    await expect(undo(mistake, { q1: 'restore' })).rejects.toThrow(InvalidAnswersError);
    expect(await contents()).toEqual(before);
    expect(await undo(mistake)).toMatchObject({ status: 'unchanged' });
    expect(await runs()).toEqual([]);
  });
});

describe('a preview that is out of date', () => {
  it('applies nothing, records the attempt and returns a new plan', async () => {
    const mistake = await act('rahul', 'Wrong prices', 'update products set price = price * 10');
    const approved = await plan(pool, mistake);
    await act('priya', 'Fix one', 'update products set price = 12 where id = 1');
    const before = await contents();

    const result = await apply(pool, mistake, approved);
    expect(result.status).toBe('stale');
    expect(outline(result.plan)).toContain('ask changed_later products {"id": 1} price');
    expect(await contents()).toEqual(before);
    expect(await runs()).toEqual([`${mistake} stale`]);

    expect(await apply(pool, mistake, result.plan)).toMatchObject({ status: 'applied' });
  });

  it('notices a change that arrives while it waits for the locks', async () => {
    const mistake = await act(
      'rahul',
      'Wrong price',
      'update products set price = 99 where id = 1',
    );
    const approved = await plan(pool, mistake);
    const priya = await pool.connect();
    try {
      await priya.query('begin');
      await priya.query('update products set price = 12 where id = 1');
      const pending = apply(pool, mistake, approved, PATIENT);
      await waitUntilBlocked(pool);
      await priya.query('commit');
      expect((await pending).status).toBe('stale');
    } finally {
      priya.release();
    }
    expect(await contents()).toMatchObject({ products: [{ id: 1, price: 12 }, {}, {}] });
  });

  it('is not caused by one more sale, because a counter is reversed by the difference', async () => {
    const mistake = await act(
      'rahul',
      'Wrong stock',
      'update products set stock = 60 where id = 1',
    );
    const approved = await plan(pool, mistake);
    await act('asha', 'Sell 10', 'update products set stock = stock - 10 where id = 1');
    expect(await apply(pool, mistake, approved)).toMatchObject({ status: 'applied' });
    expect(await contents()).toMatchObject({ products: [{ id: 1, stock: 90 }, {}, {}] });
  });

  it('is reported when a deleted row was created again before the undo could insert it', async () => {
    const mistake = await act('rahul', 'Delete customer', 'delete from customers where id = 2');
    const approved = await plan(pool, mistake);
    const other = await pool.connect();
    try {
      await other.query('begin');
      await other.query("insert into customers (email) values ('ben@example.test')");
      const pending = apply(pool, mistake, approved, PATIENT);
      await waitUntilBlocked(pool);
      await other.query('commit');
      const result = await pending;
      expect(result.status).toBe('stale');
      expect(outline(result.plan)).toEqual(['ask unique_taken customers {"id": 2}']);
    } finally {
      other.release();
    }
  });
});

describe('undoing an undo', () => {
  const mistakes: [name: string, sql: string][] = [
    ['changed values and counters', "update products set price = 1, stock = stock - 7, name = 'x'"],
    ['a delete that cascaded', 'delete from customers where id = 1'],
    [
      'inserts, updates and deletes together',
      `insert into products (name, category, price) values ('New', 'x', 1);
       update orders set product_id = 4 where id = 1;
       delete from orders where id = 2;
       update customers set email = 'changed@example.test' where id = 2;`,
    ],
  ];

  it.each(mistakes)('gives back exactly the same data after %s', async (_name, sql) => {
    await act('asha', 'Order', placeOrder(1, 1));
    await act('asha', 'Order', placeOrder(1, 2));
    const before = await contents();
    const mistake = await act('rahul', 'Mistake', sql);
    const after = await contents();
    expect(after).not.toEqual(before);

    const undone = await mustUndo(mistake);
    expect(await contents()).toEqual(before);
    const redone = await mustUndo(undone);
    expect(await contents()).toEqual(after);
    await mustUndo(redone);
    expect(await contents()).toEqual(before);
  });

  it('also takes back corrected copies, and leaves later sales alone', async () => {
    const mistake = await act(
      'rahul',
      'Wrong',
      'update products set price = 100, stock = 60 where id = 1',
    );
    await act('asha', 'Order', placeOrder(1, 1));
    const after = await contents();
    const undone = await mustUndo(mistake, { q1: 'restore' });
    expect(await contents()).toMatchObject({
      products: [{ id: 1, price: 10, stock: 99 }, {}, {}],
      orders: [{ unit_price: 10 }],
    });
    await mustUndo(undone);
    expect(await contents()).toEqual(after);
  });

  it('explains what to do instead of undoing the same action twice', async () => {
    const mistake = await act(
      'rahul',
      'Wrong price',
      'update products set price = 99 where id = 1',
    );
    const approved = await plan(pool, mistake);
    const undone = await mustUndo(mistake);
    const again = await apply(pool, mistake, approved);
    expect(again.status).toBe('already_undone');
    expect(renderResult(again)).toContain(`already undone by action ${undone}`);
    const redone = await mustUndo(undone);
    expect((await plan(pool, mistake)).warnings[0]?.message).toContain(`undo action ${redone}`);
  });

  it('lets only one of two undos at the same time succeed', async () => {
    const mistake = await act('rahul', 'Wrong stock', 'update products set stock = stock - 40');
    const approved = await plan(pool, mistake);
    const results = await Promise.all([1, 2, 3].map(() => apply(pool, mistake, approved)));
    expect(results.map(({ status }) => status).sort()).toEqual([
      'already_undone',
      'already_undone',
      'applied',
    ]);
    expect(await contents()).toMatchObject({
      products: [{ stock: 100 }, { stock: 100 }, { stock: 100 }],
    });
  });
});

describe('copies saved too late', () => {
  it('are reported when an app read the wrong price before the undo and saved its order after', async () => {
    const mistake = await act(
      'rahul',
      'Wrong price',
      'update products set price = 100 where id = 1',
    );
    await act('ben', 'Order', placeOrder(2, 1));
    const app = await pool.connect();
    try {
      await app.query('begin');
      const { rows } = await app.query<{ price: string }>(
        'select price from products where id = 1',
      );
      await mustUndo(mistake);
      await app.query(
        'insert into orders (customer_id, product_id, unit_price) values (1, 1, $1)',
        [rows[0]?.price],
      );
      await app.query('commit');
    } finally {
      app.release();
    }
    // Ben's order was part of the approved plan, so only the late one is reported.
    expect((await plan(pool, mistake)).warnings.map(({ message }) => message)).toEqual([
      expect.stringContaining('already undone'),
      expect.stringContaining('1 order saved around the time of the undo still hold'),
    ]);
  });

  it('are waited for if the order is already being saved', async () => {
    const mistake = await act(
      'rahul',
      'Wrong price',
      'update products set price = 100 where id = 1',
    );
    const approved = await plan(pool, mistake);
    const app = await pool.connect();
    try {
      await app.query('begin');
      await app.query(
        'insert into orders (customer_id, product_id, unit_price) values (1, 1, 100)',
      );
      const pending = apply(pool, mistake, approved, PATIENT);
      await waitUntilBlocked(pool);
      await app.query('commit');
      expect(await pending).toMatchObject({
        status: 'applied',
        lateCopies: [{ table: 'public.orders', pk: '{"id": 1}', column: 'unit_price' }],
      });
    } finally {
      app.release();
    }
  });
});

it('is still a success if something goes wrong after it was saved', async () => {
  const mistake = await act('rahul', 'Wrong price', 'update products set price = 100 where id = 1');
  const approved = await plan(pool, mistake);
  await withConnection(pool, async (migration) => {
    await migration.query('begin');
    const pending = await whileUndoHoldsRows(pool, async () => {
      const undo = apply(pool, mistake, approved, PATIENT);
      await waitUntilLocked(pool, 1);
      // Gets the table as soon as the undo has finished, and keeps it for longer than readers wait.
      const locked = migration.query('lock table products in access exclusive mode');
      await waitUntilBlocked(pool);
      return { undo, locked };
    });
    await pending.locked;
    const result = await pending.undo;
    expect(result).toMatchObject({
      status: 'applied',
      lateCopies: [],
      lateCheckFailed: expect.stringContaining('lock timeout') as string,
    });
    const { info, message } = describeResult(result);
    expect(message).toContain('was undone');
    expect(info.join()).toContain('could not check');
  });
  const { rows } = await pool.query('select price::int as price from products where id = 1');
  expect(rows).toEqual([{ price: 10 }]);
});

describe('orders that arrive between the preview and the undo', () => {
  let mistake: number;

  beforeEach(async () => {
    mistake = await act('rahul', 'Wrong price', 'update products set price = 100 where id = 1');
  });

  it('do not stop the undo, and are left alone and listed', async () => {
    await act('ben', 'Order 1', placeOrder(2, 1));
    const approved = await plan(pool, mistake);
    await act('ben', 'Order 2', placeOrder(2, 1));

    // "Restore" was the answer for the one order in the preview, not for the new one.
    const result = await apply(pool, mistake, approved, { answers: { q1: 'restore' } });
    expect(result).toMatchObject({
      status: 'applied',
      lateCopies: [{ pk: '{"id": 2}' }],
    });
    expect(renderResult(result)).toContain('1 order was saved after the preview');
    expect(renderResult(result)).toContain('id 2');
    expect(await contents()).toMatchObject({
      products: [{ price: 10 }, {}, {}],
      orders: [
        { id: 1, unit_price: 10 },
        { id: 2, unit_price: 100 },
      ],
    });
  });

  it('are listed even if they copied a price that someone set on purpose', async () => {
    await act('priya', 'Set price', 'update products set price = 25 where id = 1');
    await act('ravi', 'Wrong name', "update products set name = 'x' where id = 2");
    const both = await act(
      'rahul',
      'Wrong again',
      'update products set price = price * 10, stock = stock - 1 where id in (1, 2)',
    );
    await act('priya', 'Set price', 'update products set price = 30 where id = 1');
    const approved = await plan(pool, both);
    await act('ben', 'Order', placeOrder(2, 1));
    expect(await apply(pool, both, approved)).toMatchObject({
      status: 'applied',
      lateCopies: [{ pk: '{"id": 1}' }],
    });
  });

  it('still make the preview out of date if an order in it has changed', async () => {
    await act('ben', 'Order 1', placeOrder(2, 1));
    const approved = await plan(pool, mistake);
    await act('ben', 'Order 2', placeOrder(2, 1));
    await act('ben', 'Discount', 'update orders set unit_price = 90 where id = 1');
    expect((await apply(pool, mistake, approved)).status).toBe('stale');
  });

  it('still make the preview out of date if anything else has changed', async () => {
    const approved = await plan(pool, mistake);
    await act('ben', 'Order 2', placeOrder(2, 1));
    await act('priya', 'Set price', 'update products set price = 12 where id = 1');
    expect((await apply(pool, mistake, approved)).status).toBe('stale');
  });
});
