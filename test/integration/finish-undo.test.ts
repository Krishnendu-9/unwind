import { addRule, apply, plan, track, type Plan, type PlanItem } from '@unwind/core';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act as runSql, placeOrder } from '../support/actions.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

/**
 * Whoever has the operator's connection doesn't have to go through `apply`. These tests call
 * unwind.finish_undo by hand, the way an attacker would, and expect the database to see through it.
 */
let shop: TestDatabase;
let pool: pg.Pool;
let operator: pg.Pool;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  await pool.query(`
    insert into products (name, category, price, stock) values
      ('Red shoe', 'shoes', 10, 100), ('Blue shoe', 'shoes', 20, 100), ('Hat', 'hats', 5, 100);
    insert into customers (email) values ('asha@example.test'), ('ben@example.test');
    grant select, insert, update, delete on products, orders, customers to unwind_operator`);
  operator = new pg.Pool({ connectionString: shop.url, options: '-c role=unwind_operator' });
});

afterEach(async () => {
  await operator.end();
  await shop.drop();
});

const act = (sql: string): Promise<number> => runSql(pool, 'rahul', 'Mistake', sql);

interface Forgery {
  /** What the transaction really changes. */
  sql: string;
  /** What it says it did. */
  plan: unknown;
  answers?: Record<string, string>;
  /** What it changes after finishing. */
  afterwards?: string;
}

/** Records an undo without the help of `apply`. */
async function finish(target: number, { sql, plan, answers, afterwards }: Forgery): Promise<void> {
  const client = await operator.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('unwind.source', 'unwind', true)");
    await client.query(sql);
    await client.query('select unwind.finish_undo($1, $2, $3, $4)', [
      target,
      JSON.stringify(plan),
      JSON.stringify(answers ?? {}),
      'eve',
    ]);
    if (afterwards !== undefined) {
      await client.query(afterwards);
    }
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

/** Expects a refusal, and that the action can still be undone for real. */
async function expectRefused(target: number, forgery: Forgery, message: string): Promise<void> {
  await expect(finish(target, forgery)).rejects.toThrow(message);
  const { rows } = await pool.query("select from unwind.undo_run where status = 'applied'");
  expect(rows).toHaveLength(0);
  expect((await plan(operator, target)).warnings.map(({ kind }) => kind)).not.toContain(
    'already_undone',
  );
}

const without = (honest: Plan, drop: (item: PlanItem) => boolean): Plan => ({
  ...honest,
  items: honest.items.filter((item) => !drop(item)),
});

const WRONG_PRICES = "update products set price = price * 10 where category = 'shoes'";
const RIGHT_PRICES = "update products set price = price / 10 where category = 'shoes'";

describe('an undo that did not happen', () => {
  it('is refused if the plan is empty', async () => {
    const mistake = await act(WRONG_PRICES);
    const sql = "update products set name = 'Cap' where id = 3";
    await expectRefused(mistake, { sql, plan: {} }, 'not a plan for action');
    const empty = { action: { id: mistake }, items: [] };
    await expectRefused(mistake, { sql, plan: empty }, 'nothing was put back');
  });

  it('is refused if the plan is real but was not carried out', async () => {
    const mistake = await act(WRONG_PRICES);
    await expectRefused(
      mistake,
      {
        sql: "update products set name = 'Cap' where id = 3",
        plan: await plan(operator, mistake),
      },
      'price of public.products {"id": 1} was not put back',
    );
  });

  it('is refused if only some rows were put back', async () => {
    const mistake = await act(WRONG_PRICES);
    await expectRefused(
      mistake,
      { sql: 'update products set price = 10 where id = 1', plan: await plan(operator, mistake) },
      'price of public.products {"id": 2} was not put back',
    );
  });

  it('is refused if another value was written', async () => {
    const mistake = await act(WRONG_PRICES);
    const honest = await plan(operator, mistake);
    const sql = 'update products set price = 1 where id in (1, 2)';
    await expectRefused(mistake, { sql, plan: honest }, 'was not put back');
    // Claiming that this was the old value doesn't help, because the log knows better.
    const items = honest.items.map((item) => ({ ...item, to: '1.00' }));
    await expectRefused(mistake, { sql, plan: { ...honest, items } }, 'was not put back');
  });

  it('is refused if the right value was replaced again before the end', async () => {
    const mistake = await act(WRONG_PRICES);
    await expectRefused(
      mistake,
      { sql: `${RIGHT_PRICES}; ${WRONG_PRICES}`, plan: await plan(operator, mistake) },
      'was not put back',
    );
  });

  it('is refused if a deleted row came back different, or a new row is still there', async () => {
    await act(placeOrder(1, 1));
    const deleted = await act('delete from orders');
    await expectRefused(
      deleted,
      {
        sql: `insert into orders (id, customer_id, product_id, unit_price)
              overriding system value values (1, 2, 1, 10)`,
        plan: await plan(operator, deleted),
      },
      'public.orders {"id": 1} was not put back',
    );
    const added = await act("insert into customers (email) values ('eve@example.test')");
    await expectRefused(
      added,
      {
        sql: "update customers set email = 'x' where email = 'eve@example.test'",
        plan: await plan(operator, added),
      },
      'public.customers {"id": 3} was not put back',
    );
  });

  it('is refused if a counter was corrected by another amount', async () => {
    const mistake = await act('update products set stock = stock - 40 where id = 1');
    await act(placeOrder(1, 1));
    const honest = await plan(operator, mistake);
    await expectRefused(
      mistake,
      { sql: 'update products set stock = stock + 39 where id = 1', plan: honest },
      'stock of public.products {"id": 1} was not put back',
    );
    await finish(mistake, {
      sql: 'update products set stock = stock + 40 where id = 1',
      plan: honest,
    });
  });
});

describe('a plan that hides something', () => {
  it('is refused if it leaves out a value or a row that the action changed', async () => {
    const mistake = await act(`${WRONG_PRICES}; delete from customers where id = 2`);
    const honest = await plan(operator, mistake);
    const sql = `${RIGHT_PRICES};
      insert into customers (id, email) overriding system value values (2, 'ben@example.test')`;
    await expectRefused(
      mistake,
      {
        sql: 'update products set price = 10 where id = 1',
        plan: without(honest, ({ pk, table }) => table !== 'public.products' || pk !== '{"id": 1}'),
      },
      'The plan says nothing about',
    );
    await expectRefused(
      mistake,
      { sql, plan: without(honest, ({ table }) => table === 'public.customers') },
      'The plan says nothing about public.customers {"id": 2}',
    );
    await finish(mistake, { sql, plan: honest });
  });

  it('is refused if it belongs to another action', async () => {
    const mistake = await act(WRONG_PRICES);
    const other = await act('update products set price = 6 where id = 3');
    const sql = 'update products set price = 5 where id = 3';
    await expectRefused(
      mistake,
      { sql, plan: await plan(operator, other) },
      `not a plan for action ${mistake}`,
    );
  });

  it('is refused if it claims a change that has nothing to do with the action', async () => {
    const mistake = await act(WRONG_PRICES);
    const honest = await plan(operator, mistake);
    const [first] = honest.items;
    const claimed = { ...first, id: 'x', pk: '{"id": 3}', from: '5.00', to: '1.00' };
    await expectRefused(
      mistake,
      {
        sql: `${RIGHT_PRICES}; update products set price = 1 where id = 3`,
        plan: { ...honest, items: [...honest.items, claimed] },
      },
      'price of public.products {"id": 3} was not put back',
    );
  });

  it('is refused if it claims a kind of write that does not exist', async () => {
    const mistake = await act(WRONG_PRICES);
    const honest = await plan(operator, mistake);
    const items = honest.items.map((item) => ({ ...item, kind: 'trust_me' }));
    await expectRefused(
      mistake,
      { sql: RIGHT_PRICES, plan: { ...honest, items } },
      'was not put back',
    );
  });

  it('is refused if a question was answered with restore and nothing was restored', async () => {
    const mistake = await act(WRONG_PRICES);
    await act(placeOrder(1, 1));
    const honest = await plan(operator, mistake);
    await expectRefused(
      mistake,
      { sql: RIGHT_PRICES, plan: honest, answers: { q1: 'restore' } },
      'unit_price of public.orders {"id": 1} was not put back',
    );
    await expectRefused(
      mistake,
      {
        sql: `${RIGHT_PRICES}; update orders set unit_price = 1`,
        plan: {
          ...honest,
          items: honest.items.map((item) =>
            item.kind === 'ask' ? { ...item, write: { ...item.write, to: '1.00' } } : item,
          ),
        },
        answers: { q1: 'restore' },
      },
      'unit_price of public.orders {"id": 1} was not put back',
    );
    await finish(mistake, {
      sql: `${RIGHT_PRICES}; update orders set unit_price = 10`,
      plan: honest,
      answers: { q1: 'restore' },
    });
  });
});

describe('a transaction that finished an undo', () => {
  it('cannot change anything afterwards', async () => {
    const mistake = await act(WRONG_PRICES);
    await expectRefused(
      mistake,
      { sql: RIGHT_PRICES, plan: await plan(operator, mistake), afterwards: WRONG_PRICES },
      'has already finished an undo',
    );
    const { rows } = await pool.query('select price::int from products order by id');
    expect(rows).toEqual([{ price: 100 }, { price: 200 }, { price: 5 }]);
  });

  it('cannot finish a second one', async () => {
    const first = await act(WRONG_PRICES);
    const second = await act('update products set price = 6 where id = 3');
    const honest = JSON.stringify(await plan(operator, second)).replaceAll("'", "''");
    await expectRefused(
      first,
      {
        sql: `${RIGHT_PRICES}; update products set price = 5 where id = 3`,
        plan: await plan(operator, first),
        afterwards: `select unwind.finish_undo(${second}, '${honest}', '{}', 'eve')`,
      },
      'has already finished an undo',
    );
  });
});

describe('an honest undo still passes', () => {
  async function undo(target: number, answers = {}): Promise<unknown> {
    return apply(pool, target, await plan(pool, target), { answers });
  }

  it('when a column was kept out of the log after the mistake', async () => {
    const mistake = await act(`update customers set email = 'wrong@example.test' where id = 1;
      delete from customers where id = 2`);
    await addRule(pool, { kind: 'redact', table: 'customers', column: 'email' });
    expect(await undo(mistake)).toMatchObject({ status: 'applied' });
    const { rows } = await pool.query('select email from customers order by id');
    expect(rows).toEqual([{ email: 'asha@example.test' }, { email: 'ben@example.test' }]);
  });

  it('when that column was never in the log', async () => {
    await addRule(pool, { kind: 'redact', table: 'customers', column: 'email' });
    const mistake = await act(
      "update customers set email = 'wrong@example.test' where id = 1; update products set price = 1",
    );
    expect(await undo(mistake)).toMatchObject({
      status: 'applied',
      kept: [{ reason: 'not_recorded', column: 'email' }],
    });
  });

  it('when the action moved rows to other keys and back, or exchanged them', async () => {
    await pool.query(`
      create table seat (id int primary key deferrable, guest text);
      insert into seat values (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd'), (5, 'e')`);
    await track(pool, 'seat');
    const mistake = await act(`
      update seat set id = 30 where id = 3; update seat set guest = 'x' where id = 30;
      update seat set id = 40 where id = 4; update seat set id = 4 where id = 40;
      set constraints all deferred; update seat set id = 3 - id where id in (1, 2);
      update seat set id = 50 where id = 5; delete from seat where id = 50;
      insert into seat values (6, 'f'), (7, 'g'); delete from seat where id = 7;
      update products set price = 1 where id = 3`);
    const { groups } = await plan(pool, mistake);
    const key = groups.find(({ title }) => title.includes('changed id'));
    expect(await undo(mistake, { [key?.id ?? '']: 'restore' })).toMatchObject({
      status: 'applied',
    });
    const { rows } = await pool.query('select id, guest from seat order by id');
    expect(rows).toEqual([
      // Nobody can say who sat where before the exchange, so Unwind leaves those two alone.
      { id: 1, guest: 'b' },
      { id: 2, guest: 'a' },
      { id: 3, guest: 'c' },
      { id: 4, guest: 'd' },
      { id: 5, guest: 'e' },
    ]);
  });

  it('when the rules say that a column is ignored or stands for something outside', async () => {
    await pool.query('alter table products add column seen int, add column mailed text');
    await addRule(pool, { kind: 'ignore', table: 'products', column: 'seen' });
    await addRule(pool, { kind: 'external', table: 'products', column: 'mailed' });
    const mistake = await act("update products set price = 1, seen = 1, mailed = 'yes'");
    expect(await undo(mistake)).toMatchObject({ status: 'applied', kept: [] });
  });
});
