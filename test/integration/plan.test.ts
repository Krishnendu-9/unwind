import {
  ActionNotFoundError,
  addRule,
  getAction,
  plan,
  renderPlan,
  TooManyRowsError,
  track,
} from '@unwind/core';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act as runSql, outline, placeOrder } from '../support/actions.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

let shop: TestDatabase;
let pool: pg.Pool;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  await pool.query(`
    insert into products (name, category, price, stock) values
      ('Red shoe', 'shoes', 10, 100), ('Blue shoe', 'shoes', 20, 100), ('Boot', 'shoes', 30, 100),
      ('Hat', 'hats', 5, 100);
    insert into customers (email) values ('asha@example.test'), ('ben@example.test');
  `);
});

afterEach(async () => {
  await shop.drop();
});

const act = (actor: string, label: string, sql: string): Promise<number> =>
  runSql(pool, actor, label, sql);

/** Runs `fn` on new connections that start with the given server settings. */
async function withSettings<T>(options: string, fn: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const other = new pg.Pool({ connectionString: shop.url, options });
  try {
    return await fn(other);
  } finally {
    await other.end();
  }
}

/** Replaces the times in a preview, which differ on every run. */
function withoutTimes(text: string): string {
  return text.replace(/\d{1,2} \w{3,4} \d{4}, \d{2}:\d{2}/g, '<time>');
}

describe('a limit for the number of rows', () => {
  it('counts what the action changed, what changed later, and copies', async () => {
    const mistake = await act('rahul', 'Price', 'update products set price = 1 where id = 1');
    expect((await plan(pool, mistake, { maxRows: 1 })).items).toHaveLength(1);

    for (const n of [1, 2]) {
      await act('shop', 'Order', placeOrder(n, 1));
    }
    // The stock of the same product changed twice, and two orders copied the price.
    await expect(plan(pool, mistake, { maxRows: 1 })).rejects.toThrow(TooManyRowsError);
    expect((await plan(pool, mistake, { maxRows: 2 })).items).toHaveLength(3);

    const large = await act('rahul', 'All prices', 'update products set price = 2');
    await expect(plan(pool, large, { maxRows: 3 })).rejects.toThrow('more than 3 rows');
    await expect(getAction(pool, large, { maxRows: 3 })).rejects.toThrow(TooManyRowsError);
    expect((await getAction(pool, large, { maxRows: 4 })).rows).toHaveLength(4);
  });

  it('counts copies on their own too', async () => {
    const mistake = await act('rahul', 'Price', 'update products set price = 1 where id = 1');
    await act(
      'shop',
      'Orders',
      'insert into orders (customer_id, product_id, quantity, unit_price) values (1, 1, 1, 1), (2, 1, 1, 1)',
    );
    await expect(plan(pool, mistake, { maxRows: 1 })).rejects.toThrow(TooManyRowsError);
    expect((await plan(pool, mistake, { maxRows: 2 })).items).toHaveLength(3);
  });
});

describe('plan', () => {
  it('previews the wrong-price story, and changes nothing', async () => {
    const mistake = await act(
      'rahul',
      'Change price of shoes',
      `update products set price = price * 10, stock = stock - 40 where category = 'shoes'`,
    );
    await act(
      'priya',
      'Edit product',
      `update products set price = 25, description = 'Classic' where id = 2`,
    );
    await act('priya', 'Edit product', `update products set description = 'Warm' where id = 3`);
    await act('asha', 'Place order', placeOrder(1, 1));
    await act('ben', 'Place order', placeOrder(2, 1));
    await act('ben', 'Place order', placeOrder(2, 4));

    const everything = `select (select jsonb_agg(p) from products p) as products,
      (select jsonb_agg(o) from orders o) as orders, (select count(*) from unwind.change) as log,
      (select count(*) from unwind.action) as actions`;
    const before = await pool.query(everything);
    const preview = await plan(pool, mistake);
    expect((await pool.query(everything)).rows).toEqual(before.rows);

    expect(withoutTimes(renderPlan(preview))).toMatchSnapshot();
    expect(withoutTimes(renderPlan(preview, { expand: true }))).toMatchSnapshot();
    expect((await plan(pool, mistake)).fingerprint).toBe(preview.fingerprint);
  });

  it('finds a copy taken after the wrong price was raised again', async () => {
    const mistake = await act(
      'rahul',
      'Wrong price',
      'update products set price = 100 where id = 1',
    );
    await act('priya', 'Raise prices', 'update products set price = price * 1.1');
    await act('asha', 'Place order', placeOrder(1, 1));
    expect(outline(await plan(pool, mistake))).toEqual([
      'ask changed_later products {"id": 1} price',
      'ask copied_after_change orders {"id": 1} unit_price',
    ]);
  });

  it('follows copies of copies', async () => {
    await pool.query(`create table invoices (
      id int primary key, order_id int references orders, amount numeric(12, 2))`);
    await track(pool, 'invoices');
    await addRule(pool, {
      kind: 'copy',
      table: 'invoices',
      column: 'amount',
      sourceTable: 'orders',
      sourceColumn: 'unit_price',
    });
    const mistake = await act(
      'rahul',
      'Wrong price',
      'update products set price = 100 where id = 1',
    );
    await act('asha', 'Place order', placeOrder(1, 1));
    await act('ben', 'Invoice', 'insert into invoices select 1, id, unit_price from orders');
    expect(outline(await plan(pool, mistake))).toEqual([
      'restore_value products {"id": 1} price',
      'ask copied_value orders {"id": 1} unit_price',
      'ask copied_value invoices {"id": 1} amount',
    ]);
  });

  it('puts a deleted customer back before the orders', async () => {
    await act('asha', 'Place order', placeOrder(1, 1));
    await act('asha', 'Place order', placeOrder(1, 2));
    const mistake = await act('rahul', 'Delete customer', 'delete from customers where id = 1');
    expect(outline(await plan(pool, mistake))).toEqual([
      'reinsert_row customers {"id": 1}',
      'reinsert_row orders {"id": 1}',
      'reinsert_row orders {"id": 2}',
    ]);
  });

  it('asks about a deleted customer, and their orders, if the email was reused', async () => {
    await act('asha', 'Place order', placeOrder(1, 1));
    const mistake = await act('rahul', 'Delete customer', 'delete from customers where id = 1');
    await act('ben', 'Sign up', "insert into customers (email) values ('asha@example.test')");
    expect(outline(await plan(pool, mistake))).toEqual([
      'ask unique_taken customers {"id": 1}',
      'ask parent_missing orders {"id": 1}',
    ]);
  });

  it('asks about an inserted product that now has orders, and removes one that has none', async () => {
    const mistake = await act(
      'rahul',
      'Add products',
      "insert into products (name, category, price, stock) values ('A', 'x', 1, 9), ('B', 'x', 1, 9)",
    );
    await act(
      'asha',
      'Place order',
      'insert into orders (customer_id, product_id, unit_price) values (1, 5, 1)',
    );
    expect(outline(await plan(pool, mistake))).toEqual([
      'delete_row products {"id": 6}',
      'ask still_referenced products {"id": 5}',
    ]);
  });

  it('asks when someone saved the same wrong value on purpose', async () => {
    const mistake = await act(
      'rahul',
      'Wrong price',
      'update products set price = 99 where id = 1',
    );
    await act('priya', 'Confirm price', 'update products set price = 99 where id = 1');
    expect(outline(await plan(pool, mistake))).toEqual([
      'ask changed_later products {"id": 1} price',
    ]);
  });

  it('is not confused by the time zone or number format of the session', async () => {
    const mistake = await act(
      'rahul',
      'Mark as welcomed',
      `update products set price = 5.50, updated_at = '2026-01-01 00:00+00' where id = 1`,
    );
    await pool.query('delete from unwind.rule where kind = $1', ['ignore']);
    const items = await withSettings('-c timezone=Asia/Kolkata', async (kolkata) => {
      const { rows } = await kolkata.query<{ zone: string }>(
        "select current_setting('timezone') as zone",
      );
      expect(rows).toEqual([{ zone: 'Asia/Kolkata' }]);
      return outline(await plan(kolkata, mistake));
    });
    expect(items).toEqual([
      'restore_value products {"id": 1} price',
      'restore_value products {"id": 1} updated_at',
    ]);
  });

  it('keeps every digit of large keys and exact amounts', async () => {
    await pool.query('create table ledger (id bigint primary key, amount numeric)');
    await track(pool, 'ledger');
    await addRule(pool, { kind: 'counter', table: 'ledger', column: 'amount' });
    await pool.query('insert into ledger values (9007199254740993, 0.3), (9007199254740992, 7)');
    const mistake = await act(
      'rahul',
      'Adjust',
      'update ledger set amount = amount + 0.1 where id = 9007199254740993',
    );
    expect((await plan(pool, mistake)).items).toMatchObject([
      { pk: '{"id": 9007199254740993}', delta: '0.1', from: '0.4', expectedAfter: '0.3' },
    ]);
  });

  it('checks unique keys over several columns, including nulls that count as equal', async () => {
    await pool.query(`create table seat (
      id int primary key, hall text, number int, unique nulls not distinct (hall, number))`);
    await track(pool, 'seat');
    await pool.query("insert into seat values (1, 'A', null), (2, 'B', 1)");
    const mistake = await act(
      'rahul',
      'Move',
      "update seat set hall = 'C', number = 9 where id in (1)",
    );
    await pool.query("insert into seat values (3, 'A', null)");
    expect(outline(await plan(pool, mistake))).toEqual([
      'ask unique_taken seat {"id": 1} hall',
      'ask unique_taken seat {"id": 1} number',
    ]);
  });

  it('asks after the table was altered', async () => {
    const mistake = await act(
      'rahul',
      'Wrong price',
      'update products set price = 99 where id = 1',
    );
    await pool.query('alter table products add column colour text');
    const preview = await plan(pool, mistake);
    expect(outline(preview)).toEqual(['ask schema_changed products {"id": 1} price']);
    expect(preview.warnings.map(({ kind }) => kind)).toContain('uncovered_event');
  });

  it('warns about app triggers, constraints it cannot check, and untracked child tables', async () => {
    await pool.query(`
      create table notes (id int primary key, customer_id int references customers on delete cascade);
      create unique index lower_email on customers (lower(email));
      create function welcome() returns trigger language plpgsql as $$ begin return null; end $$;
      create trigger send_welcome after insert on customers for each row execute function welcome();`);
    const mistake = await act('rahul', 'Delete', 'delete from customers where id = 1');
    const { warnings } = await plan(pool, mistake);
    expect(warnings.map(({ kind }) => kind)).toEqual([
      'app_triggers',
      'unchecked_index',
      'unrecorded_children',
    ]);
    expect(warnings[0]?.message).toContain('send_welcome (on customers)');
  });

  it('works for the operator role, which can only read', async () => {
    const mistake = await act(
      'rahul',
      'Wrong price',
      'update products set price = 99 where id = 1',
    );
    await pool.query('grant select on all tables in schema public to unwind_operator');
    const items = await withSettings('-c role=unwind_operator', async (operator) => {
      const { rows } = await operator.query<{ who: string }>('select current_user as who');
      expect(rows).toEqual([{ who: 'unwind_operator' }]);
      return outline(await plan(operator, mistake));
    });
    expect(items).toEqual(['restore_value products {"id": 1} price']);
  });

  it('says so when there is no such action', async () => {
    await expect(plan(pool, 999)).rejects.toThrow(ActionNotFoundError);
  });
});

describe('addRule', () => {
  it.each([
    [{ kind: 'counter', table: 'products', column: 'name' }, 'must be a whole number or numeric'],
    [{ kind: 'counter', table: 'products', column: 'nope' }, 'has no column nope'],
    [{ kind: 'counter', table: 'products', column: 'stock' }, 'rule_only_once'],
    [{ kind: 'ignore', table: 'pg_class', column: 'relname' }, 'is not tracked'],
    [
      {
        kind: 'copy',
        table: 'customers',
        column: 'email',
        sourceTable: 'products',
        sourceColumn: 'name',
      },
      'there are 0 foreign keys between them',
    ],
  ] as const)('refuses %o', async (rule, message) => {
    await expect(addRule(pool, rule)).rejects.toThrow(message);
  });

  it('does nothing for a suggested rule until someone approves it', async () => {
    await pool.query("update unwind.rule set status = 'suggested' where kind = 'copy'");
    const mistake = await act(
      'rahul',
      'Wrong price',
      'update products set price = 99 where id = 1',
    );
    await act('asha', 'Place order', placeOrder(1, 1));
    expect(outline(await plan(pool, mistake))).toEqual(['restore_value products {"id": 1} price']);
  });
});
