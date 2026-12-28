import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  clearLog,
  readActions,
  readChanges,
  readTargets,
  type LoggedChange,
} from '../support/log.js';
import { createShop, type Shop } from '../support/shop.js';

describe('capture', () => {
  let shop: Shop;

  beforeAll(async () => {
    shop = await createShop();
  });

  afterAll(async () => {
    await shop.drop();
  });

  beforeEach(async () => {
    await shop.pool.query(`
      delete from orders; delete from reviews; delete from products; delete from customers;
      insert into products values (1, 'Red shoe', 'Nice', 10.00, 100), (2, 'Blue shoe', '', 20.00, 50);
      insert into customers values (1, 'asha@example.test'), (2, 'ben@example.test');
      insert into orders values (1, 1, 1, 10.00), (2, 1, 2, 20.00);
      insert into reviews values (1, 1, 'Good');
    `);
    await clearLog(shop.pool);
  });

  /** Runs one statement as the app role and returns what was logged. */
  async function write(sql: string): Promise<LoggedChange[]> {
    await shop.appPool.query(sql);
    return readChanges(shop.pool);
  }

  it('logs an insert', async () => {
    const changes = await write("insert into products values (3, 'Hat', 'Warm', 5.50, 7)");
    expect(changes).toMatchObject([
      {
        table_name: 'public.products',
        op: 'I',
        pk: { id: 3 },
        old_row: null,
        new_row: { id: 3, name: 'Hat', description: 'Warm', price: 5.5, stock: 7 },
        changed_cols: null,
      },
    ]);
  });

  it('logs an update with both rows and the changed columns', async () => {
    const changes = await write('update products set price = 99, stock = 1 where id = 1');
    expect(changes).toMatchObject([
      {
        op: 'U',
        pk: { id: 1 },
        new_pk: null,
        old_row: { name: 'Red shoe', price: 10, stock: 100 },
        new_row: { name: 'Red shoe', price: 99, stock: 1 },
        changed_cols: ['price', 'stock'],
      },
    ]);
  });

  it('logs a delete', async () => {
    const changes = await write('delete from orders where id = 1');
    expect(changes).toMatchObject([
      { op: 'D', pk: { id: 1 }, old_row: { id: 1, unit_price: 10 }, new_row: null },
    ]);
  });

  it('logs one change per row', async () => {
    const changes = await write('update products set price = price * 10');
    expect(changes.map((change) => change.pk)).toEqual([{ id: 1 }, { id: 2 }]);
    expect(await readActions(shop.pool)).toHaveLength(1);
  });

  it('logs an update that saves the same value, and records the column', async () => {
    const changes = await write('update products set price = 10.00 where id = 1');
    expect(changes).toMatchObject([{ op: 'U', pk: { id: 1 }, changed_cols: [] }]);
    expect(await readTargets(shop.pool)).toEqual(['public.products.price']);
  });

  it('records every column named in a SET list, once per action', async () => {
    await shop.appPool.query(`
      begin;
      update products set price = 1, name = 'x' where id = 1;
      update products set price = 2 where id = 2;
      commit`);
    expect(await readTargets(shop.pool)).toEqual(['public.products.name', 'public.products.price']);
  });

  it('handles INSERT ... ON CONFLICT DO UPDATE as an update when the row exists', async () => {
    const changes = await write(
      `insert into products values (1, 'x', '', 10, 0)
       on conflict (id) do update set price = excluded.price`,
    );
    expect(changes).toMatchObject([{ op: 'U', pk: { id: 1 }, changed_cols: [] }]);
    expect(await readTargets(shop.pool)).toEqual(['public.products.price']);
  });

  it('does not create an action when an update matches no rows', async () => {
    expect(await write('update products set price = 1 where id = 999')).toEqual([]);
    expect(await readActions(shop.pool)).toEqual([]);
  });

  it('logs cascaded deletes under the same action as the delete that caused them', async () => {
    const changes = await write('delete from customers where id = 1');
    expect(new Set(changes.map((change) => change.action_id)).size).toBe(1);
    const summary = changes.map((change) => `${change.op} ${change.table_name}`);
    expect(summary.sort()).toEqual([
      'D public.customers',
      'D public.orders',
      'D public.orders',
      'U public.reviews',
    ]);
    const review = changes.find((change) => change.table_name === 'public.reviews');
    expect(review).toMatchObject({
      old_row: { customer_id: 1 },
      new_row: { customer_id: null },
      changed_cols: ['customer_id'],
    });
  });

  it("records a write without runAction as an action with source 'unknown'", async () => {
    await write('update products set price = 1 where id = 1');
    expect(await readActions(shop.pool)).toMatchObject([
      { label: null, actor: null, source: 'unknown' },
    ]);
  });

  it("does not let an app role claim the source 'unwind'", async () => {
    await shop.appPool.query(`
      begin;
      select set_config('unwind.source', 'unwind', true);
      update products set price = 1 where id = 1;
      commit`);
    expect(await readActions(shop.pool)).toMatchObject([{ source: 'unknown' }]);
  });

  it('does not let an app attach its writes to an older action', async () => {
    await write('update products set price = 1 where id = 1');
    const [first] = await readActions(shop.pool);
    await shop.appPool.query(`
      begin;
      select set_config('unwind.action_id', '${first?.id ?? ''}', true);
      update products set price = 2 where id = 1;
      commit`);
    expect(await readActions(shop.pool)).toHaveLength(2);
  });

  it('logs nothing for a transaction that rolls back', async () => {
    await shop.appPool.query('begin; update products set price = 1; rollback');
    expect(await readChanges(shop.pool)).toEqual([]);
    expect(await readActions(shop.pool)).toEqual([]);
  });

  it('survives a rolled-back savepoint that held the first write', async () => {
    await shop.appPool.query(`
      begin;
      savepoint s;
      update products set price = 1 where id = 1;
      rollback to s;
      update products set price = 2 where id = 2;
      commit`);
    expect(await readChanges(shop.pool)).toMatchObject([{ pk: { id: 2 } }]);
    expect(await readActions(shop.pool)).toHaveLength(1);
  });

  it('logs the old key, and the new key, when an update changes the primary key', async () => {
    const changes = await write('update reviews set id = 50 where id = 1');
    expect(changes).toMatchObject([{ op: 'U', pk: { id: 1 }, new_pk: { id: 50 } }]);
  });
});

describe('capture of awkward values and tables', () => {
  let shop: Shop;

  beforeAll(async () => {
    shop = await createShop();
  });

  afterAll(async () => {
    await shop.drop();
  });

  beforeEach(async () => {
    await clearLog(shop.pool);
  });

  it('logs the same instant the same way, whatever the session time zone', async () => {
    await shop.pool.query(`
      create table visit (id int primary key, at timestamptz, during tstzrange, wait interval);
      select unwind.track('visit')`);
    const client = await shop.pool.connect();
    try {
      for (const [id, zone] of [
        [1, 'UTC'],
        [2, 'Asia/Kolkata'],
      ]) {
        await client.query("select set_config('timezone', $1, false)", [zone]);
        await client.query("select set_config('datestyle', $1, false)", [
          id === 1 ? 'ISO, DMY' : 'German',
        ]);
        await client.query("select set_config('intervalstyle', $1, false)", [
          id === 1 ? 'postgres' : 'iso_8601',
        ]);
        await client.query(
          `insert into visit select $1::int, i, tstzrange(i, null), interval '90 minutes'
           from (select to_timestamp(1767225600)) t (i)`,
          [id],
        );
      }
    } finally {
      client.release(true);
    }
    const [first, second] = (await readChanges(shop.pool)).map((change) => change.new_row);
    expect(first?.['at']).toBe('2026-01-01T00:00:00+00:00');
    expect({ ...second, id: 1 }).toEqual(first);
  });

  it('keeps every digit of large and decimal numbers', async () => {
    await shop.pool.query(`
      create table ledger (id bigint primary key, amount numeric);
      select unwind.track('ledger');
      insert into ledger values (9007199254740993, 0.12345678901234567890123)`);
    const { rows } = await shop.pool.query(
      "select pk ->> 'id' as id, new_row ->> 'amount' as amount from unwind.change",
    );
    expect(rows).toEqual([{ id: '9007199254740993', amount: '0.12345678901234567890123' }]);
  });

  it('handles composite keys, generated columns and names that need quoting', async () => {
    await shop.pool.query(`
      create schema "Odd Schema";
      create table "Odd Schema"."Order Line" (
        "order" int, "Line No" int, qty int, doubled int generated always as (qty * 2) stored,
        primary key ("order", "Line No"));
      select unwind.track('"Odd Schema"."Order Line"');
      insert into "Odd Schema"."Order Line" values (1, 2, 3);
      update "Odd Schema"."Order Line" set qty = 4`);
    expect(await readChanges(shop.pool)).toMatchObject([
      { op: 'I', table_name: '"Odd Schema"."Order Line"', pk: { order: 1, 'Line No': 2 } },
      { op: 'U', changed_cols: ['doubled', 'qty'] },
    ]);
    expect(await readTargets(shop.pool)).toEqual(['"Odd Schema"."Order Line".qty']);
  });

  it('keeps the real order when an app trigger updates the same row again', async () => {
    await shop.pool.query(`
      create table task (id int primary key, state int);
      create function advance() returns trigger language plpgsql as $$
        begin
          if new.state = 2 then update task set state = 3 where id = new.id; end if;
          return null;
        end $$;
      create trigger "AAA first" after update on task for each row execute function advance();
      select unwind.track('task');
      insert into task values (1, 1);
      update task set state = 2`);
    const states = (await readChanges(shop.pool)).map((change) => change.new_row?.['state']);
    expect(states).toEqual([1, 2, 3]);
  });
});
