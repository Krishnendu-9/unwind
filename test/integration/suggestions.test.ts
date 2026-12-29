import { readFile } from 'node:fs/promises';
import {
  apply,
  approveRule,
  describeTables,
  install,
  listRules,
  plan,
  rejectRule,
  saveSuggestions,
  track,
  type SuggestedLinks,
} from '@unwind/core';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KEY, readSchema, SCHEMAS, type Links } from '../links/key.js';
import { act, placeOrder } from '../support/actions.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { connectAs, createDemoShop } from '../support/demo.js';

describe.each(SCHEMAS)('the tested schema %s', (name) => {
  it('is described in the same words as in the test, and all its links can be stored', async () => {
    const { pool, drop } = await createTestDatabase();
    try {
      const sql = readSchema(name);
      await pool.query(sql);
      await install(pool);
      const names = [...sql.matchAll(/create table (\w+)/g)].map((match) => match[1] ?? '');
      for (const table of names) {
        await track(pool, table);
      }
      const tables = await describeTables(pool, names);
      // What a generated column is worked out from is left out, because it can hold values.
      expect(tables.map((table) => table.sql).join('\n')).toBe(
        sql.replaceAll(/always as \(.+\) stored/g, 'always as (...) stored'),
      );

      const { copies, counters }: Links = KEY[name];
      const reason = 'Because';
      const links = {
        copies: copies.map((copy) => ({ ...copy, reason })),
        counters: counters.map((counter) => ({ ...counter, reason })),
      };
      const { added, unusable } = await saveSuggestions(pool, tables, links, { by: 'a-model' });
      expect(unusable).toEqual([]);
      expect(added).toHaveLength(copies.length + counters.length);
      for (const { id } of added) {
        await approveRule(pool, id);
      }
    } finally {
      await drop();
    }
  });
});

describe('suggestions', () => {
  let shop: TestDatabase;
  let pool: pg.Pool;

  beforeEach(async () => {
    shop = await createDemoShop();
    pool = shop.pool;
    await pool.query(await readFile('demo/roles.sql', 'utf8'));
    await pool.query(`
      insert into products (name, category, price, stock) values
        ('Red shoe', 'shoes', 10, 100), ('Blue shoe', 'shoes', 20, 100);
      insert into customers (email) values ('asha@example.test')`);
  });

  afterEach(async () => {
    await shop.drop();
  });

  const reason = 'It looks like one';
  const copyOf = (sourceColumn: string, through = 'product_id'): SuggestedLinks['copies'][0] => ({
    table: 'orders',
    column: 'unit_price',
    sourceTable: 'products',
    sourceColumn,
    through,
    reason,
  });
  const counter = (table: string, column: string): SuggestedLinks['counters'][0] => ({
    table,
    column,
    reason,
  });

  async function suggest(
    links: Partial<SuggestedLinks>,
    db = pool,
  ): ReturnType<typeof saveSuggestions> {
    const all = { copies: [], counters: [], ...links };
    return saveSuggestions(db, await describeTables(db), all, { by: 'a-model' });
  }

  it('cannot change what an undo does until a person approves them', async () => {
    await pool.query('delete from unwind.rule');
    const mistake = await act(pool, 'rahul', 'Wrong', 'update products set price = 99, stock = 60');
    await act(pool, 'shop', 'Order', placeOrder(1, 1));
    await act(pool, 'priya', 'Right price', 'update products set price = 25 where id = 2');
    const before = await plan(pool, mistake);

    // One of them is wrong: a price isn't a counter.
    const { added } = await suggest({
      copies: [copyOf('price')],
      counters: [counter('products', 'stock'), counter('products', 'price')],
    });
    expect(added.map(({ status, origin }) => [status, origin])).toEqual(
      Array(3).fill(['suggested', 'ai']),
    );
    expect(await plan(pool, mistake)).toEqual(before);

    // The same with a rejected one. An approved one shows that this test would notice a difference.
    const [copy, stock, price] = added;
    await rejectRule(pool, price?.id ?? 0);
    expect(await plan(pool, mistake)).toEqual(before);
    await approveRule(pool, stock?.id ?? 0);
    expect((await plan(pool, mistake)).fingerprint).not.toBe(before.fingerprint);
    await rejectRule(pool, stock?.id ?? 0);

    // An undo that was previewed before the suggestions goes ahead unchanged.
    expect((await apply(pool, mistake, before)).status).toBe('applied');
    const { rows } = await pool.query('select unit_price::int from orders');
    expect(rows).toEqual([{ unit_price: 99 }]);
    expect((await listRules(pool)).find(({ id }) => id === copy?.id)?.status).toBe('suggested');
  });

  it('keep the reason and the name of the model', async () => {
    const { added } = await suggest({ counters: [counter('orders', 'quantity')] });
    expect(added).toMatchObject([
      { kind: 'counter', table: 'public.orders', column: 'quantity', minValue: null },
    ]);
    expect(added).toMatchObject([{ note: reason, createdBy: 'a-model', approvedBy: null }]);
  });

  it('leave out what is known, and what a person turned down', async () => {
    await rejectRule(pool, (await listRules(pool)).find(({ kind }) => kind === 'copy')?.id ?? 0);
    const links = {
      copies: [copyOf('price')], // turned down
      counters: [
        counter('products', 'stock'), // approved already
        counter('products', 'updated_at'), // described by another kind of rule
        counter('orders', 'quantity'), // new
        counter('public.orders', '"quantity"'), // the same again
      ],
    };
    const first = await suggest(links);
    expect(first).toMatchObject({ added: [{ column: 'quantity' }], known: 4, unusable: [] });
    expect(await suggest(links)).toEqual({ added: [], known: 5, unusable: [] });
  });

  it('leave out what does not fit the tables, and say why', async () => {
    await pool.query('delete from unwind.rule');
    await pool.query('create table "Odd Table" ("My Key" text primary key, code int)');
    await track(pool, '"Odd Table"');
    const { added, unusable } = await suggest({
      copies: [
        copyOf('cost'),
        copyOf('price', 'quantity'),
        { ...copyOf('price'), sourceTable: 'orders', sourceColumn: 'unit_price' },
        { ...copyOf('price', 'id'), sourceTable: 'Odd Table', sourceColumn: 'code' },
      ],
      counters: [counter('nonsense', 'stock'), counter('products', 'name')],
    });
    expect(added).toEqual([]);
    expect(unusable.map(({ problem }) => problem)).toEqual([
      'public.products has no column cost',
      'quantity of public.orders does not lead to one row of public.products',
      'it would be a copy of itself',
      'id of public.orders does not lead to one row of public."Odd Table"',
      'there is no table nonsense',
      expect.stringContaining('A counter must be a whole number'),
    ]);
    expect(unusable[0]?.suggestion).toBe('copy orders.unit_price=products.cost');
  });

  it('follow a key with several columns, and a second foreign key', async () => {
    await pool.query('delete from unwind.rule');
    await pool.query(`
      create table line (order_no int, n int, price int, primary key (order_no, n));
      create table refund (
        id int primary key, order_no int, n int, other_n int, amount int,
        foreign key (order_no, n) references line, foreign key (order_no, other_n) references line)`);
    for (const table of ['line', 'refund']) {
      await track(pool, table);
    }
    const copy = {
      table: 'refund',
      column: 'amount',
      sourceTable: 'line',
      sourceColumn: 'price',
      reason,
    };
    const { added, unusable } = await suggest({
      copies: [
        { ...copy, through: 'order_no' },
        { ...copy, through: 'other_n' },
      ],
    });
    expect(added.map(({ join }) => join)).toEqual([{ order_no: 'order_no', other_n: 'n' }]);
    // order_no is part of both keys, so it doesn't say which one is meant.
    expect(unusable).toMatchObject([
      { problem: 'order_no of public.refund does not lead to one row of public.line' },
    ]);
    const [, refund] = await describeTables(pool, ['line', 'refund']);
    expect(refund?.sql).toContain(
      '  foreign key (order_no, other_n) references line (order_no, n)',
    );
  });

  it('describe only tracked tables, and never what they hold', async () => {
    await pool.query("create table secret (id int primary key, note text default 'hidden-word')");
    const all = await describeTables(pool);
    expect(all.map(({ name }) => name)).toEqual([
      'public.customers',
      'public.orders',
      'public.products',
    ]);
    expect(await describeTables(pool, ['products'])).toEqual([all[2]]);
    await expect(describeTables(pool, ['secret'])).rejects.toThrow('public.secret is not tracked');
    await expect(describeTables(pool, ['nonsense'])).rejects.toThrow('does not exist');
    await track(pool, 'secret');
    const text = (await describeTables(pool)).map(({ sql }) => sql).join('');
    expect(text).toContain('create table secret');
    expect(text).not.toMatch(/hidden-word|Red shoe|asha/);
  });

  it('can be made by a user with the operator role', async () => {
    const operator = connectAs(shop, 'unwind_web');
    try {
      const { added } = await suggest({ counters: [counter('orders', 'quantity')] }, operator);
      expect(added).toHaveLength(1);
    } finally {
      await operator.end();
    }
  });

  it('are refused before anything is sent if the user may not store them', async () => {
    const app = connectAs(shop, 'shop_app');
    try {
      await expect(describeTables(app)).rejects.toThrow('permission denied');
    } finally {
      await app.end();
    }
  });
});
