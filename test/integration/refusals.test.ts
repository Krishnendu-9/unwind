import {
  apply,
  forget,
  getAction,
  plan,
  recordRefusal,
  renderAction,
  renderPlan,
} from '@unwind/core';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act as runSql } from '../support/actions.js';
import { createDemoShop } from '../support/demo.js';
import { createShop, type Shop } from '../support/shop.js';
import type { TestDatabase } from '../support/database.js';

describe('refused attempts', () => {
  let shop: TestDatabase;
  let pool: pg.Pool;

  beforeEach(async () => {
    shop = await createDemoShop();
    pool = shop.pool;
    await pool.query(`
      insert into products (name, category, price, stock) values
        ('Red shoe', 'shoes', 10, 5), ('Blue shoe', 'shoes', 20, 5);
      insert into customers (email) values ('asha@example.test'), ('ben@example.test')`);
  });

  afterEach(async () => {
    await shop.drop();
  });

  const act = (label: string, sql: string): Promise<number> => runSql(pool, 'rahul', label, sql);
  const refuse = (table: string, id: number, label = 'Place an order'): Promise<void> =>
    recordRefusal(pool, { table, pk: { id }, label, reason: 'not found', actor: 'shop' });
  const warnings = async (id: number): Promise<string[]> =>
    (await plan(pool, id)).warnings
      .filter(({ kind }) => kind === 'refused')
      .map(({ message }) => message);

  it('are named in the preview if they came after the mistake and involve its rows', async () => {
    await refuse('customers', 1, 'Too early');
    const mistake = await act('Delete customer', 'delete from customers where id = 1');
    await refuse('customers', 1);
    await refuse('customers', 1);
    await refuse('customers', 2, 'Another customer');
    await refuse('products', 1, 'Another table');

    const [message, ...others] = await warnings(mistake);
    expect(others).toEqual([]);
    expect(message).toContain('2 attempts');
    expect(message).toContain('Place an order (not found), 2 times');
    expect(message).not.toMatch(/early|Another/);
    expect(renderPlan(await plan(pool, mistake))).toContain('Place an order (not found)');

    const action = await getAction(pool, mistake);
    expect(action.refusals).toHaveLength(2);
    expect(action.refusals[0]).toMatchObject({
      label: 'Place an order',
      reason: 'not found',
      actor: 'shop',
    });
    expect(renderAction(action)).toMatch(/shop: Place an order \(not found\)/);
  });

  it('are found for a row the mistake created, changed, or gave another key', async () => {
    const created = await act(
      'Sign up',
      "insert into customers (email) values ('new@example.test')",
    );
    await refuse('customers', 3);
    expect(await warnings(created)).toHaveLength(1);

    const changed = await act('Sell all', 'update products set stock = 0 where id = 2');
    await refuse('products', 2);
    expect(await warnings(changed)).toHaveLength(1);

    await pool.query("create table coupon (code text primary key); select unwind.track('coupon')");
    await pool.query("insert into coupon values ('SAVE10')");
    const renamed = await act('Rename', "update coupon set code = 'SAVE20'");
    for (const code of ['SAVE10', 'SAVE20', 'OTHER']) {
      await recordRefusal(pool, { table: 'coupon', pk: { code }, label: `Use ${code}` });
    }
    expect((await getAction(pool, renamed)).refusals.map(({ label }) => label)).toEqual([
      'Use SAVE10',
      'Use SAVE20',
    ]);
  });

  it('do not make a preview out of date', async () => {
    const mistake = await act('Delete customer', 'delete from customers where id = 1');
    const preview = await plan(pool, mistake);
    await refuse('customers', 1);
    expect((await apply(pool, mistake, preview)).status).toBe('applied');
  });

  it('are not blamed on a mistake that was already undone', async () => {
    const mistake = await act('Delete customer', 'delete from customers where id = 1');
    await refuse('customers', 1, 'During');
    await apply(pool, mistake, await plan(pool, mistake));
    await refuse('customers', 1, 'Afterwards');
    expect((await getAction(pool, mistake)).refusals.map(({ label }) => label)).toEqual(['During']);
  });

  it('are erased together with the person they are about', async () => {
    const mistake = await act('Delete customer', 'delete from customers where id = 1');
    await refuse('customers', 1, 'Order by asha');
    await refuse('customers', 2, 'Order by ben');
    await forget(pool, 'customers', { id: 1 });
    const { rows } = await pool.query('select label from unwind.refused_attempt');
    expect(rows).toEqual([{ label: 'Order by ben' }]);
    expect(await warnings(mistake)).toEqual([]);
  });

  it('are shortened, so that a report never becomes a large one', async () => {
    const long = 'ab'.repeat(100_000);
    await recordRefusal(pool, {
      table: 'customers',
      pk: { id: 1 },
      label: long,
      reason: long,
      actor: long,
    });
    const { rows } = await pool.query(
      'select length(label) as label, length(reason) as reason, length(actor) as actor from unwind.refused_attempt',
    );
    expect(rows).toEqual([{ label: 500, reason: 500, actor: 200 }]);

    await pool.query("create table coupon (code text primary key); select unwind.track('coupon')");
    await expect(
      recordRefusal(pool, { table: 'coupon', pk: { code: long }, label: 'x' }),
    ).rejects.toThrow('too long');
  });

  describe('when there are too many', () => {
    /** As if the app had reported 9,999 refusals of another customer at this time. */
    const flood = (ago: string): Promise<unknown> =>
      pool.query(
        `insert into unwind.refused_attempt (label, refs, created_at)
         select 'Flood', '{"table": "public.customers", "pk": {"id": "2"}}', clock_timestamp() - $1::interval
         from generate_series(1, 9999)`,
        [ago],
      );
    const count = async (): Promise<number> =>
      (await pool.query('select from unwind.refused_attempt')).rowCount ?? 0;

    it('are no longer kept, and the preview says that some are missing', async () => {
      const before = await act('Rename', "update products set name = 'X' where id = 1");
      const mistake = await act('Delete customer', 'delete from customers where id = 1');
      await flood('0');
      await refuse('customers', 1, 'The last one');
      expect((await warnings(mistake)).join()).not.toContain('not kept');
      const preview = await plan(pool, mistake);

      // The app must not fail because of this.
      await refuse('customers', 1, 'Too many');
      await refuse('customers', 1, 'Too many');
      expect(await count()).toBe(10_000);
      const message = (await warnings(mistake)).join();
      expect(message).toContain('1 attempt involving');
      expect(message).toContain('Some reports were not kept');
      expect(await warnings(before)).toEqual([
        expect.stringContaining('Some reports were not kept'),
      ]);
      expect(renderAction(await getAction(pool, mistake))).toContain('Some reports were not kept');
      // It is only a remark, so the preview stays valid.
      expect((await apply(pool, mistake, preview)).status).toBe('applied');

      const later = await act('Rename', "update products set name = 'Y' where id = 2");
      await pool.query("update unwind.refusal_gap set hour = hour - interval '1 hour'");
      expect(await warnings(later)).toEqual([]);
    });

    it('are kept again after an hour', async () => {
      await flood('61 minutes');
      await refuse('customers', 1);
      await refuse('customers', 1);
      expect(await count()).toBe(10_001);
    });
  });

  it.each([
    [{ table: 'customers', pk: { email: 'x' } }, 'primary key of public.customers is id'],
    [{ table: 'customers', pk: {} }, 'primary key of public.customers is id'],
    [{ table: 'customers', pk: { id: 1, name: 'x' } }, 'primary key of public.customers is id'],
    [{ table: 'nonsense', pk: { id: 1 } }, 'does not exist'],
  ])('need the key of a real table: %j', async (row, message) => {
    await expect(recordRefusal(pool, { ...row, label: 'x' })).rejects.toThrow(message);
  });
});

describe('the app role', () => {
  let shop: Shop;

  beforeEach(async () => {
    shop = await createShop();
  });

  afterEach(async () => {
    await shop.drop();
  });

  it('can only record refusals once it is allowed to, and still nothing else', async () => {
    const refusal = { table: 'customers', pk: { id: 1 }, label: 'Place an order' };
    await expect(recordRefusal(shop.appPool, refusal)).rejects.toThrow('permission denied');

    const { rows } = await shop.appPool.query<{ name: string }>(
      'select quote_ident(current_user) as name',
    );
    await shop.pool.query(`grant unwind_app to ${rows[0]?.name ?? ''}`);
    await recordRefusal(shop.appPool, refusal);
    const { rowCount } = await shop.pool.query('select from unwind.refused_attempt');
    expect(rowCount).toBe(1);

    for (const sql of [
      'select * from unwind.refused_attempt',
      'delete from unwind.refusal_gap',
      'delete from unwind.refused_attempt',
      'insert into unwind.refused_attempt (label) values ($$x$$)',
      'select * from unwind.change',
      'delete from unwind.action',
      "select unwind.untrack('products')",
      "select unwind.prune_step('30 days')",
      "select unwind.add_rule('counter', 'products', 'stock')",
    ]) {
      await expect(shop.appPool.query(sql)).rejects.toThrow('permission denied');
    }
  });
});
