import { apply, forget, plan, prune, sealLog } from '@unwind/core';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act as runSql, outline, placeOrder } from '../support/actions.js';
import { withConnection } from '../support/blocking.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

let shop: TestDatabase;
let pool: pg.Pool;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  await pool.query(`
    insert into products (name, category, price, stock) values
      ('Red shoe', 'shoes', 10, 100), ('Blue shoe', 'shoes', 20, 100);
    insert into customers (email) values ('asha@example.test'), ('ben@example.test')`);
});

afterEach(async () => {
  await shop.drop();
});

const act = (actor: string, label: string, sql: string): Promise<number> =>
  runSql(pool, actor, label, sql);

async function column<T>(sql: string): Promise<T[]> {
  const { rows } = await pool.query<[T]>({ text: sql, rowMode: 'array' });
  return rows.map(([value]) => value);
}

/** Makes everything logged so far look older. */
async function age(interval: string): Promise<void> {
  await pool.query(`
    update unwind.action set created_at = created_at - interval '${interval}',
      xact_start = xact_start - interval '${interval}';
    update unwind.change set created_at = created_at - interval '${interval}';
    update unwind.uncovered_event set created_at = created_at - interval '${interval}'`);
}

describe('prune', () => {
  it('deletes old actions with everything that belongs to them, and keeps newer ones', async () => {
    const old = await act('rahul', 'Old', 'update products set price = 1');
    expect(await apply(pool, old, await plan(pool, old))).toMatchObject({ status: 'applied' });
    await pool.query('alter table products add column note text');
    await age('40 days');
    const recent = await act('priya', 'Recent', 'update products set price = 2 where id = 1');

    const counts = await prune(pool, '30 days', { dryRun: true });
    expect(await column('select count(*)::int from unwind.action')).not.toEqual([1]);
    expect(await prune(pool, '30 days')).toEqual(counts);
    expect(counts.changes).toBe(8);

    expect(await column('select id::int from unwind.action')).toEqual([recent]);
    for (const table of ['undo_run', 'uncovered_event']) {
      expect(await column(`select count(*)::int from unwind.${table}`)).toEqual([0]);
    }
    expect(await column('select distinct action_id::int from unwind.targeted_column')).toEqual([
      recent,
    ]);
    expect((await apply(pool, recent, await plan(pool, recent))).status).toBe('applied');
  });

  it('keeps a later change even if its transaction began long before the mistake', async () => {
    await withConnection(pool, async (slow) => {
      await slow.query('begin');
      await slow.query("update customers set email = 'new@example.test' where id = 1");
      const mistake = await act('rahul', 'Wrong', 'update products set price = 99');
      await slow.query('update products set price = 12 where id = 1');
      await slow.query('commit');
      // By date, the slow action is old and the mistake is not.
      await pool.query(
        `update unwind.action set created_at = now() - interval '31 days' where id <> $1`,
        [mistake],
      );
      await pool.query(
        `update unwind.change set created_at = now() - interval '31 days' where action_id <> $1`,
        [mistake],
      );
      await prune(pool, '30 days');
      expect(outline(await plan(pool, mistake))).toEqual([
        'restore_value products {"id": 2} price',
        'ask changed_later products {"id": 1} price',
      ]);
    });
  });

  it('can still undo an undo whose target is gone', async () => {
    const mistake = await act('rahul', 'Wrong', 'update products set price = 99 where id = 1');
    await age('40 days');
    const undone = await apply(pool, mistake, await plan(pool, mistake));
    await prune(pool, '30 days');
    const id = undone.status === 'applied' ? undone.undoActionId : 0;
    expect((await apply(pool, id, await plan(pool, id))).status).toBe('applied');
    expect(await column('select price::float8 from products where id = 1')).toEqual([99]);
  });

  it('remembers that an action was undone, even if the undo itself was erased from the log', async () => {
    const mistake = await act('rahul', 'Wrong', 'update products set price = 99 where id = 1');
    expect((await apply(pool, mistake, await plan(pool, mistake))).status).toBe('applied');
    // Only the undo loses its changes here, as if the row had got another key in between.
    await pool.query('delete from unwind.change where action_id = $1', [mistake + 1]);
    await age('40 days');
    await pool.query('update unwind.change set created_at = now() where action_id = $1', [mistake]);
    await prune(pool, '30 days');
    expect((await apply(pool, mistake, await plan(pool, mistake))).status).toBe('already_undone');
  });

  it('goes in steps that each leave a log without gaps', async () => {
    for (let n = 1; n <= 6; n++) {
      await act('shop', `Sale ${n}`, `update products set stock = stock - ${n}`);
    }
    await sealLog(pool);
    await age('40 days');
    const recent = await act('priya', 'Recent', 'update products set price = 2 where id = 1');
    // Nothing is sealed twice, and aging changed what was sealed. So only the numbers are compared.
    const all = await prune(pool, '30 days', { dryRun: true });
    const left: number[][] = [];
    const counts = await prune(pool, '30 days', {
      step: 5,
      onStep: async () => {
        left.push(
          await column<number>('select distinct action_id::int from unwind.change order by 1'),
        );
      },
    });
    expect(counts).toEqual(all);
    expect(left.length).toBeGreaterThan(2);
    for (const [n, ids] of left.entries()) {
      // What is left is always the newest part, without an action missing in between.
      const before = left[n - 1] ?? ids;
      expect(before.slice(-ids.length)).toEqual(ids);
      expect(
        await column(
          'select count(*)::int from unwind.change c where not exists (select from unwind.action a where a.id = c.action_id)',
        ),
      ).toEqual([0]);
    }
    expect(await column('select id::int from unwind.action')).toEqual([recent]);
  });

  it('takes a large action as a whole, even if it has more changes than a step', async () => {
    await pool.query(`insert into products (name, category, price, stock)
      select 'Hat ' || n, 'hats', 5, 1 from generate_series(1, 30) n`);
    await act('rahul', 'Large', 'update products set price = 7');
    await act('rahul', 'Small', 'update products set price = 8 where id = 1');
    await age('40 days');
    const sizes: number[] = [];
    await prune(pool, '30 days', { step: 4, onStep: ({ changes }) => void sizes.push(changes) });
    expect(sizes).toContain(32);
    expect(await column('select count(*)::int from unwind.action')).toEqual([0]);
  });

  it('keeps an action that was still going on at that time, and everything after its start', async () => {
    await withConnection(pool, async (slow) => {
      await act('shop', 'Before', 'update products set stock = 90 where id = 2');
      await slow.query('begin');
      await slow.query("update customers set email = 'new@example.test' where id = 1");
      await act('shop', 'Meanwhile', 'update products set stock = 80 where id = 2');
      await slow.query('update products set stock = 70 where id = 1');
      await slow.query('commit');
      await age('40 days');
      await pool.query(
        'update unwind.change set created_at = now() where id = (select max(id) from unwind.change)',
      );
      for (const step of [1, 100]) {
        const dry = await prune(pool, '30 days', { dryRun: true });
        expect(await prune(pool, '30 days', { step })).toEqual(dry);
        expect(await column('select label from unwind.action order by id')).toEqual([
          null,
          'Meanwhile',
        ]);
      }
    });
  });

  it('refuses to delete very recent actions', async () => {
    await expect(prune(pool, '10 minutes', { dryRun: true })).rejects.toThrow('an hour old');
    await expect(prune(pool, '10 minutes')).rejects.toThrow('at least an hour old');
  });
});

describe('forget', () => {
  /** Everything the unwind schema holds, as one text. */
  async function wholeLog(): Promise<string> {
    const tables = await column<string>(
      "select format('%I.%I', schemaname, tablename) from pg_tables where schemaname = 'unwind'",
    );
    const parts = await Promise.all(
      tables.map((table) => column<string>(`select t::text from ${table} t`)),
    );
    return parts.flat().join('\n');
  }

  it('erases every trace of a deleted customer, also from stored undo plans', async () => {
    await act(
      'shop',
      'Change email',
      "update customers set email = 'asha2@example.test' where id = 1",
    );
    const mistake = await act('rahul', 'Delete customers', 'delete from customers');
    const undone = await apply(pool, mistake, await plan(pool, mistake));
    expect(undone.status).toBe('applied');
    await act('shop', 'Close account', 'delete from customers where id = 1');
    expect(await wholeLog()).toContain('asha');

    const counted = await forget(pool, 'customers', { id: 1 }, { dryRun: true });
    expect(await wholeLog()).toContain('asha');
    expect(await forget(pool, 'customers', { id: 1 }, { by: 'support' })).toEqual(counted);
    expect(counted).toEqual({
      changes: 5,
      actions: 5,
      undoPlans: 1,
      stillExists: false,
      related: {},
    });

    const log = await wholeLog();
    expect(log).not.toContain('asha');
    // The other customer is still there, and so is the fact that something was erased.
    expect(log).toContain('ben@example.test');
    expect(
      await column("select distinct table_name || ' by ' || erased_by from unwind.erasure"),
    ).toEqual(['public.customers by support']);
  });

  it('makes a later preview say what is missing, and undoes the rest', async () => {
    const mistake = await act('rahul', 'Delete customers', 'delete from customers');
    await forget(pool, 'customers', { id: 1 });
    const preview = await plan(pool, mistake);
    expect(outline(preview)).toEqual(['reinsert_row customers {"id": 2}']);
    expect(preview.warnings.map(({ message }) => message)).toContainEqual(
      expect.stringContaining('1 change to public.customers was erased from the log'),
    );
    expect((await apply(pool, mistake, preview)).status).toBe('applied');
    expect(await column('select id from customers')).toEqual([2]);
  });

  it('warns if copies may be missing because rows were erased later', async () => {
    const mistake = await act('rahul', 'Wrong', 'update products set price = 99');
    await act('shop', 'Order', placeOrder(1, 1));
    await forget(pool, 'orders', { id: 1 });
    expect((await plan(pool, mistake)).warnings.map(({ kind }) => kind)).toContain('erased');
  });

  it('says that the row still exists, and which other rows point at it', async () => {
    await act('shop', 'Order', placeOrder(1, 1));
    await act('shop', 'Order', placeOrder(1, 2));
    expect(await forget(pool, 'customers', { id: '1' })).toMatchObject({
      stillExists: true,
      related: { 'public.orders': 2 },
    });
  });

  it('follows a row whose key was changed', async () => {
    await pool.query(`create table member (email text primary key, name text)`);
    await pool.query("select unwind.track('member')");
    await pool.query("insert into member values ('old@example.test', 'Asha')");
    await pool.query("update member set email = 'new@example.test'");
    await pool.query("update member set name = 'Asha B'");
    await pool.query('delete from member');
    expect(await forget(pool, 'member', { email: 'old@example.test' })).toMatchObject({
      changes: 4,
    });
    expect(await wholeLog()).not.toMatch(/Asha B|(old|new)@example/);
  });

  it('takes a single value for the key, and refuses a key the table does not have', async () => {
    expect(await forget(pool, 'customers', '1', { dryRun: true })).toMatchObject({ changes: 1 });
    await expect(forget(pool, 'customers', { idd: 1 })).rejects.toThrow(
      'The primary key of customers is id',
    );
    await expect(forget(pool, 'nonsense', '1')).rejects.toThrow('There is no table nonsense');
  });

  it('works for a table that was dropped, and refuses an unknown one', async () => {
    await pool.query('drop table orders; drop table customers');
    expect(await forget(pool, 'public.customers', { id: 1 })).toMatchObject({
      changes: 1,
      stillExists: false,
    });
    await expect(forget(pool, 'nonsense', { id: 1 })).rejects.toThrow('There is no table nonsense');
  });

  it.each([
    'select unwind.prune_step($$30 days$$)',
    'select unwind.count_old($$30 days$$)',
    "select unwind.forget('customers', $${}$$)",
  ])('is not for the operator, and nor is prune: %s', async (sql) => {
    await withConnection(pool, async (client) => {
      await client.query('begin');
      await client.query('set local role unwind_operator');
      await expect(client.query(sql)).rejects.toThrow('permission denied');
    });
  });
});
