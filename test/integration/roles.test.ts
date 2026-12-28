import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, type Shop } from '../support/shop.js';

describe('roles', () => {
  let shop: Shop;

  beforeAll(async () => {
    shop = await createShop();
    await shop.appPool.query("insert into products values (1, 'Red shoe', '', 10, 100)");
  });

  afterAll(async () => {
    await shop.drop();
  });

  /** Runs one statement as another role, then rolls back. */
  async function runAs(role: string, sql: string): Promise<unknown[]> {
    const client = await shop.pool.connect();
    try {
      await client.query('begin');
      await client.query(`set local role ${role}`);
      const { rows } = await client.query(sql);
      return rows as unknown[];
    } finally {
      await client.query('rollback');
      client.release();
    }
  }

  it.each([
    "update unwind.change set old_row = '{}'",
    'delete from unwind.change',
    'truncate unwind.change',
    "insert into unwind.action (txid) values ('1')",
    'delete from unwind.action',
    'select * from unwind.change',
    "select unwind.untrack('products')",
    "select unwind.begin_migration('products')",
  ])('the app role cannot run: %s', async (sql) => {
    await expect(shop.appPool.query(sql)).rejects.toThrow('permission denied');
  });

  it('the app role cannot switch capture off', async () => {
    await expect(shop.appPool.query('alter table products disable trigger all')).rejects.toThrow(
      'must be owner',
    );
    await expect(shop.appPool.query("set session_replication_role = 'replica'")).rejects.toThrow(
      'permission denied',
    );
  });

  it('the operator role can read the log but not rewrite it', async () => {
    await expect(runAs('unwind_operator', 'select * from unwind.change')).resolves.toHaveLength(1);
    await expect(runAs('unwind_operator', 'delete from unwind.change')).rejects.toThrow(
      'permission denied',
    );
  });

  const suggestion = (columns: string, values: string): string =>
    `insert into unwind.rule (kind, table_name, column_name${columns})
     values ('counter', 'public.products', 'stock'${values})`;

  it('the AI role can only add suggestions', async () => {
    await expect(
      runAs('unwind_ai', suggestion(', status, origin', ", 'suggested', 'ai'")),
    ).resolves.toEqual([]);
    for (const attempt of [
      suggestion('', ''),
      suggestion(', status, origin', ", 'approved', 'ai'"),
      suggestion(', status, origin', ", 'suggested', 'human'"),
    ]) {
      await expect(runAs('unwind_ai', attempt)).rejects.toThrow('row-level security');
    }
  });

  it.each([
    'select * from public.products',
    'select * from unwind.change',
    'select * from unwind.rule',
    "update unwind.rule set status = 'approved'",
  ])('the AI role cannot run: %s', async (sql) => {
    await expect(runAs('unwind_ai', sql)).rejects.toThrow('permission denied');
  });
});
