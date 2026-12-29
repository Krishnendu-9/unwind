import { addRule, apply, plan, track, type ApplyResult } from '@unwind/core';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { act as runSql, outline } from '../support/actions.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

let shop: TestDatabase;
let pool: pg.Pool;

async function openShop(): Promise<void> {
  shop = await createDemoShop();
  pool = shop.pool;
}

const closeShop = async (): Promise<void> => {
  await shop.drop();
};

const act = (sql: string): Promise<number> => runSql(pool, 'rahul', 'Mistake', sql);

async function undo(actionId: number, answers = {}): Promise<ApplyResult> {
  return apply(pool, actionId, await plan(pool, actionId), { answers });
}

async function rowsOf(table: string): Promise<unknown[]> {
  const { rows } = await pool.query<{ row: unknown }>(
    `select to_jsonb(t) as row from ${table} t order by 1`,
  );
  return rows.map(({ row }) => row);
}

/** Runs a mistake, undoes it, and checks that the table is back as it was. Then redoes it. */
async function expectRoundTrip(table: string, sql: string): Promise<void> {
  const before = await rowsOf(table);
  const mistake = await act(sql);
  const after = await rowsOf(table);
  expect(after).not.toEqual(before);
  const result = await undo(mistake);
  expect(result).toMatchObject({ status: 'applied', kept: [] });
  expect(await rowsOf(table)).toEqual(before);
  if (result.status === 'applied') {
    expect(await undo(result.undoActionId)).toMatchObject({ status: 'applied' });
    expect(await rowsOf(table)).toEqual(after);
  }
}

describe('orders of writing that PostgreSQL accepts', () => {
  beforeAll(openShop);
  afterAll(closeShop);

  async function table(name: string, definition: string, rows: string): Promise<void> {
    await pool.query(`create table ${name} (${definition}); insert into ${name} values ${rows}`);
    await track(pool, name);
  }

  it('hands a unique value from row to row', async () => {
    await table('badge', 'id int primary key, code text unique', "(1, 'a'), (2, 'b'), (3, 'c')");
    await expectRoundTrip(
      'badge',
      `update badge set code = 'd' where id = 3;
       update badge set code = 'c' where id = 2;
       update badge set code = 'b' where id = 1;`,
    );
  });

  it('removes a new row before putting back the old one that had the same unique value', async () => {
    await table('locker', 'id int primary key, code text unique', "(1, 'a')");
    await expectRoundTrip('locker', "delete from locker; insert into locker values (2, 'a')");
  });

  it('restores a tree inside one table', async () => {
    await table(
      'folder',
      'id int primary key, parent_id int references folder on delete cascade',
      '(3, 3), (2, 3), (1, 2)',
    );
    await expectRoundTrip('folder', 'delete from folder where id = 3');
  });

  it('restores rows that point at each other if a constraint can wait', async () => {
    await pool.query(`
      create table team (id int primary key, leader_id int);
      create table person (id int primary key, team_id int references team);
      alter table team add foreign key (leader_id) references person deferrable;
      begin; set constraints all deferred;
      insert into team values (1, 1); insert into person values (1, 1); commit`);
    await track(pool, 'team');
    await track(pool, 'person');
    const mistake = await act(
      'update team set leader_id = null; delete from person; delete from team',
    );
    expect((await undo(mistake)).status).toBe('applied');
    expect(await rowsOf('team')).toEqual([{ id: 1, leader_id: 1 }]);
    expect(await rowsOf('person')).toEqual([{ id: 1, team_id: 1 }]);
  });

  it('restores columns together when a check covers both', async () => {
    await table('booking', 'id int primary key, a int, b int, check (a < b)', '(1, 1, 2)');
    await expectRoundTrip('booking', 'update booking set a = 10, b = 20');
  });

  it('restores composite keys, generated columns and names that need quoting', async () => {
    await table(
      '"Order Line"',
      `"order" int, "Line No" int, "unwind row" int, twice int generated always as ("unwind row" * 2) stored,
       primary key ("order", "Line No")`,
      '(1, 1, 5), (1, 2, 6)',
    );
    await expectRoundTrip(
      '"Order Line"',
      'delete from "Order Line" where "Line No" = 1; update "Order Line" set "unwind row" = 9',
    );
  });
});

describe('column types', () => {
  beforeAll(openShop);
  afterAll(closeShop);

  it('restores every value exactly, whatever its type', async () => {
    await pool.query(`
      create type mood as enum ('happy', 'sad');
      create type size as (w int, h numeric);
      create domain positive as int check (value > 0);
      create table everything (
        id bigint primary key, n numeric, f float8, r real, b bool, t text, c char(5), by bytea,
        d date, ts timestamp, tz timestamptz, i interval, u uuid, j jsonb, a int[], ta text[][],
        rng int4range, tr tstzrange, ip inet, m mood, s size, p positive, x bit(3), tm timetz);
      insert into everything values (
        9007199254740993, 1234567890.123456789012345678901234567890, 0.1, 1.1, true,
        E'quote '' " \\\\ tab \\t \\u00e9 \\U0001F600', 'ab', '\\x00ff10', '0044-03-15 BC', 'infinity',
        '2026-06-01 12:00:00.123456+05:30', '1 year 2 mons 3 days 04:05:06.789',
        'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '{"k": [1.50, null, "x"], "big": 12345678901234567890}',
        '{1,null,3}', '{{a,"b,c"},{"",null}}', '[1,10)', '[2026-01-01 00:00+00,)', '10.0.0.0/8', 'sad',
        '(3,4.50)', 7, B'101', '10:00+02');
      insert into everything (id, n, f) values (2, 'NaN', '-infinity');`);
    await track(pool, 'everything');
    const exact = async (): Promise<string[]> => {
      const { rows } = await pool.query<{ row: string }>(
        'select e::text as row from everything e order by id',
      );
      return rows.map(({ row }) => row);
    };

    const before = await exact();
    const deleted = await act('delete from everything');
    expect((await undo(deleted)).status).toBe('applied');
    expect(await exact()).toEqual(before);

    const changed = await act(`update everything set n = 1, f = 1, r = 1, b = false, t = '', c = '',
      by = null, d = null, ts = null, tz = now(), i = null, u = null, j = '1', a = null, ta = null,
      rng = null, tr = null, ip = null, m = 'happy', s = null, p = 1, x = B'000', tm = null`);
    expect((await undo(changed)).status).toBe('applied');
    expect(await exact()).toEqual(before);
  });
});

describe('when something gets in the way', () => {
  beforeEach(async () => {
    await openShop();
    await pool.query(`
      insert into products (name, category, price, stock) values ('Red shoe', 'shoes', 10, 100);
      insert into customers (email) values ('asha@example.test');
      insert into orders (customer_id, product_id, unit_price) values (1, 1, 10);`);
  });
  afterEach(closeShop);

  it('lets app triggers run, and reports what they changed', async () => {
    await pool.query(`
      create table notice (id int generated always as identity primary key, body text);
      create function notify_price() returns trigger language plpgsql as $$
        begin insert into notice (body) values ('price is ' || new.price); return null; end $$;
      create trigger notify_price after update on products for each row execute function notify_price()`);
    await track(pool, 'notice');
    const mistake = await act('update products set price = 99');
    expect(await undo(mistake)).toMatchObject({
      status: 'applied',
      sideEffects: [{ table: 'public.notice', rows: 1 }],
    });
    // The first notice was written by the mistake itself, so it goes. The undo caused the second.
    expect(await rowsOf('notice')).toEqual([{ id: 2, body: 'price is 10.00' }]);
  });

  it('rolls back if an app trigger changes a value that the undo just wrote', async () => {
    await pool.query(`
      create function take_stock() returns trigger language plpgsql as $$
        begin update products set stock = stock - 1 where id = new.product_id; return null; end $$;
      create trigger take_stock after insert on orders for each row execute function take_stock()`);
    const mistake = await act('delete from orders; update products set stock = stock + 1');
    const before = await rowsOf('products');
    const result = await undo(mistake);
    expect(result).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining(
        'stock of public.products {"id": 1} should be 100 but is 99',
      ) as string,
    });
    expect(await rowsOf('products')).toEqual(before);
    expect(await rowsOf('orders')).toEqual([]);
  });

  it('rolls back everything if a constraint it could not check is broken', async () => {
    const mistake = await act(
      "update products set price = 99; update customers set email = 'new@example.test'",
    );
    await pool.query(`
      create unique index one_per_domain on customers (split_part(email, '@', 1));
      insert into customers (email) values ('asha@elsewhere.test')`);
    const result = await undo(mistake);
    expect(result).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('one_per_domain') as string,
    });
    expect(await rowsOf('products')).toMatchObject([{ price: 99 }]);
    const { rows } = await pool.query('select status from unwind.undo_run');
    expect(rows).toEqual([{ status: 'failed' }]);
  });

  it('gives up politely if a row stays locked', async () => {
    const mistake = await act('update products set price = 99');
    const approved = await plan(pool, mistake);
    const other = await pool.connect();
    try {
      await other.query('begin');
      await other.query('select from products for update');
      const result = await apply(pool, mistake, approved, { lockTimeoutMs: 100 });
      expect(result).toMatchObject({
        status: 'failed',
        reason: expect.stringContaining('you can try again') as string,
      });
    } finally {
      await other.query('rollback');
      other.release();
    }
    expect((await apply(pool, mistake, approved)).status).toBe('applied');
  });

  it('puts an old key back if a person says so', async () => {
    await pool.query(`
      create table country (code text primary key, name text);
      create table city (id int primary key, country text references country on update cascade);
      insert into country values ('IN', 'India'); insert into city values (1, 'IN')`);
    await track(pool, 'country');
    await track(pool, 'city');
    const mistake = await act("update country set code = 'XX'");
    expect(outline(await plan(pool, mistake))).toEqual([
      'ask key_changed country {"code": "XX"} code',
      'ask parent_missing city {"id": 1} country',
    ]);
    expect((await undo(mistake, { q1: 'restore' })).status).toBe('applied');
    expect(await rowsOf('country')).toEqual([{ code: 'IN', name: 'India' }]);
    expect(await rowsOf('city')).toEqual([{ id: 1, country: 'IN' }]);
  });

  describe.each(['', 'deferrable'])(
    'puts rows back that moved to other keys (%s)',
    (deferrable) => {
      const undoMoves = async (...sql: string[]): Promise<string | undefined> => {
        await pool.query(`
        create table seat (id int primary key ${deferrable}, guest text);
        insert into seat values (1, 'a'), (2, 'b'), (3, 'c')`);
        await track(pool, 'seat');
        const [mistake = '', ...later] = sql;
        const id = await act(mistake);
        for (const statement of later) {
          await act(statement);
        }
        const { groups } = await plan(pool, id);
        const answers = groups.flatMap((group) =>
          group.options.some(({ value }) => value === 'restore')
            ? [[group.id, 'restore'] as const]
            : [],
        );
        return (await undo(id, Object.fromEntries(answers))).status;
      };
      const guests = async (): Promise<string | undefined> => {
        const { rows } = await pool.query<{ all: string }>(
          "select string_agg(id || guest, ' ' order by id) as all from seat",
        );
        return rows[0]?.all;
      };

      it.each([
        ['update seat set id = 4 where id = 3; update seat set id = 3 where id = 1'],
        ['update seat set id = 4 where id = 1; update seat set id = 1 where id = 3'],
        ["update seat set id = 9 where id = 1; insert into seat values (1, 'new')"],
        ['update seat set id = id + 10; update seat set id = id - 9'],
      ])('after: %s', async (mistake) => {
        expect(await undoMoves(mistake)).toBe('applied');
        expect(await guests()).toBe('1a 2b 3c');
      });

      it('but not if the old key was given to another row later', async () => {
        const moved = 'update seat set id = 9 where id = 1';
        expect(await undoMoves(moved, "insert into seat values (1, 'new')")).toBe('unchanged');
        expect(await guests()).toBe('1new 2b 3c 9a');
      });

      it('and explains that two rows cannot change places', async () => {
        const exchange =
          'update seat set id = 9 where id = 1; update seat set id = 1 where id = 3; update seat set id = 3 where id = 9';
        await expect(undoMoves(exchange)).rejects.toThrow('would have to change places');
        expect(await guests()).toBe('1c 2b 3a');
      });
    },
  );

  it('never puts a row back under a key it only had after an exchange', async () => {
    await pool.query(`
      create table seat (id int primary key deferrable, guest text);
      insert into seat values (1, 'a'), (2, 'b'), (3, 'c')`);
    await track(pool, 'seat');
    const mistake = await act(`
      delete from seat where id = 3;
      update seat set id = 3 - id where id in (1, 2);
      delete from seat where id = 2`);
    expect(outline(await plan(pool, mistake))).toEqual([
      'reinsert_row seat {"id": 3}',
      'note unclear_history seat {"id": 1}',
      'note unclear_history seat {"id": 2}',
    ]);
    expect((await undo(mistake)).status).toBe('applied');
    expect(await rowsOf('seat')).toEqual([
      { id: 1, guest: 'b' },
      { id: 3, guest: 'c' },
    ]);
  });

  it('asks separately about a deleted row and the new row that has its key', async () => {
    await pool.query(`
      create table seat (id int primary key, guest text);
      insert into seat values (1, 'a'), (2, 'b')`);
    await track(pool, 'seat');
    const mistake = await act(`
      update seat set id = 5 where id = 1;
      insert into seat values (1, 'new');
      delete from seat where id = 5`);
    await act("update seat set guest = 'newer' where id = 1");
    const preview = await plan(pool, mistake);
    expect(outline(preview)).toEqual([
      'ask key_taken seat {"id": 1}',
      'ask changed_after_insert seat {"id": 1}',
    ]);
    const [deleted, added] = preview.items.map(({ id }) => id);
    expect(deleted).not.toBe(added);
    const result = await apply(pool, mistake, preview, { answers: { [added ?? '']: 'restore' } });
    expect(result.status).toBe('applied');
    expect(await rowsOf('seat')).toEqual([{ id: 2, guest: 'b' }]);
  });

  it('does not offer to restore a key that PostgreSQL always chooses itself', async () => {
    const mistake = await act('delete from orders; update customers set id = default');
    const { groups } = await plan(pool, mistake);
    const question = groups.find(({ title }) => title.includes('changed id'));
    expect(question?.options.map(({ value }) => value)).toEqual(['keep']);
  });

  it('can restore a customer with their orders after the tables were altered', async () => {
    const mistake = await act('delete from customers');
    await pool.query(
      'alter table customers add column phone text; alter table orders add column note text',
    );
    const preview = await plan(pool, mistake);
    expect(outline(preview)).toEqual([
      'ask schema_changed customers {"id": 1}',
      'ask schema_changed orders {"id": 1}',
    ]);
    const all = Object.fromEntries(preview.groups.map(({ id }) => [id, 'restore']));
    expect((await undo(mistake, all)).status).toBe('applied');
    expect(await rowsOf('orders')).toMatchObject([{ id: 1, customer_id: 1, note: null }]);
  });

  it('works for the operator role with only the rights it needs on the shop', async () => {
    await pool.query(
      'grant select, insert, update, delete on products, orders, customers to unwind_operator',
    );
    const mistake = await act('delete from customers; update products set price = 99');
    const operator = new pg.Pool({
      connectionString: shop.url,
      options: '-c role=unwind_operator',
    });
    try {
      const result = await apply(operator, mistake, await plan(operator, mistake), {
        actor: 'support',
      });
      expect(result.status).toBe('applied');
      await expect(operator.query('update unwind.action set undoes_action_id = 1')).rejects.toThrow(
        'permission denied',
      );
      await expect(operator.query("select unwind.finish_undo(1, '{}', '{}', 'x')")).rejects.toThrow(
        'has not carried out an undo',
      );
    } finally {
      await operator.end();
    }
    expect(await rowsOf('orders')).toHaveLength(1);
  });

  it('subtracts exactly, also from decimals', async () => {
    await pool.query('create table wallet (id int primary key, balance numeric)');
    await track(pool, 'wallet');
    await addRule(pool, { kind: 'counter', table: 'wallet', column: 'balance' });
    await pool.query('insert into wallet values (1, 0.1)');
    const mistake = await act('update wallet set balance = balance + 0.2');
    await pool.query('update wallet set balance = balance + 0.7');
    expect((await undo(mistake)).status).toBe('applied');
    expect(await rowsOf('wallet')).toEqual([{ id: 1, balance: 0.8 }]);
  });
});
