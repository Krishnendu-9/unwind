import { addAccount, changeAccount, findAccount, forget, listAccounts } from '@unwind/core';
import { createServer } from '../support/contract.js';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, placeOrder } from '../support/actions.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

let shop: TestDatabase;
let pool: pg.Pool;
let server: Awaited<ReturnType<typeof createServer>>;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  server = await createServer(pool, { webRoot: 'packages/web' });
  await pool.query(`
    insert into products (name, category, price, stock) values ('Red shoe', 'shoes', 10, 100);
    insert into customers (email) values ('asha@example.test')`);
});

afterEach(async () => {
  await server.close();
  await shop.drop();
});

interface Reply {
  status: number;
  text: string;
  body: {
    actions?: { id: number }[];
    rules?: { table: string }[];
    fingerprint?: string;
    questions?: { id: string; itemIds: string[] }[];
    result?: { status: string };
    tables?: string[] | null;
  };
}

type Ask = (method: 'GET' | 'POST', path: string, payload?: object) => Promise<Reply>;

/** Somebody with an account for these tables. */
async function person(
  name: string,
  tables: string[] | undefined,
  role: 'viewer' | 'operator' | 'admin' = 'operator',
): Promise<Ask> {
  const token = await addAccount(pool, { name, role, ...(tables && { tables }) });
  return async (method, path, payload) => {
    const reply = await server.inject({
      method,
      url: `/api${path}`,
      headers: { authorization: `Bearer ${token}` },
      ...(payload && { payload }),
    });
    return { status: reply.statusCode, text: reply.body, body: reply.json<Reply['body']>() };
  };
}

const idsIn = ({ body }: Reply): number[] => (body.actions ?? []).map(({ id }) => id);

const approvalOf = ({ body }: Reply, answer?: 'restore'): object => ({
  fingerprint: body.fingerprint,
  items: body.questions?.flatMap(({ itemIds }) => itemIds) ?? [],
  ...(answer && {
    answers: Object.fromEntries((body.questions ?? []).map(({ id }) => [id, answer])),
  }),
});

const SECRETS = /asha|ben@|customers/i;

describe('an account for some tables', () => {
  it('only sees actions that changed nothing else, and cannot tell that there are others', async () => {
    const price = await act(pool, 'rahul', 'Wrong price', 'update products set price = 99');
    const email = await act(
      pool,
      'priya',
      'New address of Asha',
      "update customers set email = 'asha2@example.test'",
    );
    const both = await act(
      pool,
      'priya',
      'Merge for Asha',
      "update products set stock = 5; update customers set email = 'ben@example.test'",
    );
    const ask = await person('Omar', ['products']);
    const list = await ask('GET', '/actions');
    expect(list.status).toBe(200);
    expect(idsIn(list)).toContain(price);
    expect(idsIn(list)).not.toContain(email);
    expect(idsIn(list)).not.toContain(both);
    expect(list.text).not.toMatch(SECRETS);
    expect(idsIn(await ask('GET', '/actions?actor=priya'))).toEqual([]);

    const nothing = await ask('GET', '/actions/999999');
    for (const hidden of [email, both]) {
      for (const [method, path, payload] of [
        ['GET', '', undefined],
        ['POST', '/plan', undefined],
        ['POST', '/apply', { fingerprint: 'a'.repeat(64), items: [] }],
      ] as const) {
        const reply = await ask(method, `/actions/${hidden}${path}`, payload);
        expect(reply.status, `${method} ${hidden}${path}`).toBe(404);
        expect(reply.text.replace(String(hidden), '999999')).toBe(nothing.text);
      }
    }

    const everything = await person('Ada', undefined, 'admin');
    expect(idsIn(await everything('GET', '/actions'))).toEqual(
      expect.arrayContaining([price, email, both]),
    );
  });

  it('can undo what it sees', async () => {
    const mistake = await act(pool, 'rahul', 'Wrong price', 'update products set price = 99');
    const ask = await person('Omar', ['products']);
    expect((await ask('GET', `/actions/${mistake}`)).status).toBe(200);
    const preview = await ask('POST', `/actions/${mistake}/plan`);
    const done = await ask('POST', `/actions/${mistake}/apply`, approvalOf(preview));
    expect(done).toMatchObject({ status: 200, body: { result: { status: 'applied' } } });
    const { rows } = await pool.query('select price::float8 as price from products');
    expect(rows).toEqual([{ price: 10 }]);
  });

  it('gets no preview if the undo would involve copies in another table', async () => {
    const mistake = await act(pool, 'rahul', 'Wrong price', 'update products set price = 99');
    const ask = await person('Omar', ['products']);
    // Until the order exists, nothing but the product is involved.
    const before = await ask('POST', `/actions/${mistake}/plan`);
    expect(before.status).toBe(200);
    await act(pool, 'shop', 'Order of Asha', placeOrder(1, 1));

    const preview = await ask('POST', `/actions/${mistake}/plan`);
    expect(preview.status).toBe(403);
    expect(preview.text).toContain("tables that your account can't see");
    expect(preview.text).not.toMatch(/orders|asha/i);
    // Nor can it approve the preview from before.
    const applied = await ask('POST', `/actions/${mistake}/apply`, approvalOf(before));
    expect(applied.status).toBe(403);
    const { rows } = await pool.query('select price::float8 as price from products');
    expect(rows).toEqual([{ price: 99 }]);

    const more = await person('Olga', ['products', 'orders']);
    expect((await more('POST', `/actions/${mistake}/plan`)).status).toBe(200);
  });

  it('gets no preview if rows of another table point at one that would be deleted', async () => {
    const mistake = await act(
      pool,
      'rahul',
      'Product twice',
      "insert into products (name, category, price, stock) values ('Blue shoe', 'shoes', 20, 5)",
    );
    const ask = await person('Omar', ['products']);
    expect((await ask('POST', `/actions/${mistake}/plan`)).status).toBe(200);
    await act(
      pool,
      'shop',
      'Order of Asha',
      'insert into orders (customer_id, product_id, unit_price) values (1, 2, 1)',
    );
    const preview = await ask('POST', `/actions/${mistake}/plan`);
    expect(preview.status).toBe(403);
    expect(preview.text).not.toMatch(/orders|asha/i);
  });

  it('is not told the names of rows in other tables', async () => {
    await act(
      pool,
      'shop',
      'Order',
      'insert into orders (customer_id, product_id, unit_price) values (1, 1, 10)',
    );
    const mistake = await act(pool, 'rahul', 'Clear', 'delete from orders');
    const all = await person('Ada', undefined, 'admin');
    expect((await all('POST', `/actions/${mistake}/plan`)).text).toContain('asha@example.test');
    const ask = await person('Omar', ['orders']);
    const preview = await ask('POST', `/actions/${mistake}/plan`);
    expect(preview.status).toBe(200);
    expect(preview.text).not.toMatch(/asha|Red shoe/);
  });

  it('is not told what somebody called an action that it only sees a part of', async () => {
    const mistake = await act(pool, 'rahul', 'Wrong price', 'update products set price = 99');
    await act(
      pool,
      'priya',
      'Discount for asha@example.test',
      "update products set price = 50; update customers set email = 'asha2@example.test'",
    );
    const ask = await person('Omar', ['products']);
    const preview = await ask('POST', `/actions/${mistake}/plan`);
    expect(preview.status).toBe(200);
    expect(preview.text).toContain('priya');
    expect(preview.text).not.toContain('asha');
  });

  it('does not see an action again because the other part of it was erased', async () => {
    const both = await act(
      pool,
      'priya',
      'Merge for Asha',
      "update products set stock = 5; update customers set email = 'asha2@example.test'",
    );
    const only = await act(pool, 'priya', 'Asha again', "update customers set email = 'x@y.test'");
    await pool.query('delete from customers');
    await forget(pool, 'customers', '1');
    const ask = await person('Omar', ['products']);
    const list = await ask('GET', '/actions');
    expect(idsIn(list)).not.toContain(both);
    expect(idsIn(list)).not.toContain(only);
    expect((await ask('GET', `/actions/${both}`)).status).toBe(404);
  });

  it('only sees rules about its tables', async () => {
    const all = await person('Ada', undefined, 'admin');
    const tables = async (ask: Ask): Promise<Set<string>> =>
      new Set((await ask('GET', '/rules')).body.rules?.map(({ table }) => table));
    expect(await tables(all)).toContain('public.orders');
    const ask = await person('Omar', ['products']);
    expect(await tables(ask)).toEqual(new Set(['public.products']));
    // A rule about orders that names products too.
    const orders = await person('Olga', ['orders']);
    expect((await orders('GET', '/rules')).text).not.toContain('products');
  });

  it('can be changed, which counts from the next request', async () => {
    const email = await act(pool, 'priya', 'Email', "update customers set email = 'a@b.test'");
    const ask = await person('Omar', ['products']);
    expect((await ask('GET', '/me')).body.tables).toEqual(['public.products']);
    expect((await ask('GET', `/actions/${email}`)).status).toBe(404);
    expect(await changeAccount(pool, 'omar', { tables: ['public.customers', 'products'] })).toBe(
      true,
    );
    expect((await ask('GET', `/actions/${email}`)).status).toBe(200);
    expect(await changeAccount(pool, 'Omar', { tables: null })).toBe(true);
    expect((await ask('GET', '/me')).body.tables).toBeNull();
    expect(await changeAccount(pool, 'nobody', { tables: null })).toBe(false);
    expect(await listAccounts(pool)).toMatchObject([{ name: 'Omar', tables: null }]);
  });

  it('needs tables that Unwind knows, and cannot be an admin', async () => {
    const add = (tables: string[], role: 'viewer' | 'admin' = 'viewer'): Promise<string> =>
      addAccount(pool, { name: 'Omar', role, tables });
    await expect(add(['product'])).rejects.toThrow("Unwind doesn't track a table product");
    await expect(add([])).rejects.toThrow('at least one table');
    await expect(add(['products'], 'admin')).rejects.toThrow('admin');
    const ada = await addAccount(pool, { name: 'Ada', role: 'admin' });
    await expect(changeAccount(pool, 'Ada', { tables: ['products'] })).rejects.toThrow('admin');
    expect(await findAccount(pool, ada)).toMatchObject({ tables: null });
    // Somebody may still have to look at what was in a table that is gone.
    await pool.query('drop table orders; drop table customers');
    await add(['public.customers']);
    expect(await listAccounts(pool)).toMatchObject([{ tables: null }, { name: 'Omar' }]);
  });
});
