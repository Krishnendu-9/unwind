import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { track, type PreviewView, type ResultView } from '@unwind/core';
import { createServer, type ActionList } from '@unwind/server';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act as runSql, placeOrder } from '../support/actions.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { connectAs, createDemoShop } from '../support/demo.js';

type Server = Awaited<ReturnType<typeof createServer>>;

const token = randomUUID();
let shop: TestDatabase;
let pool: pg.Pool;
let server: Server;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  server = await createServer(pool, { token, webRoot: 'packages/web' });
  await pool.query(`
    insert into products (name, category, price, stock) values
      ('Red shoe', 'shoes', 10, 100), ('Blue shoe', 'shoes', 20, 100);
    insert into customers (email) values ('asha@example.test'), ('ben@example.test')`);
});

afterEach(async () => {
  await server.close();
  await shop.drop();
});

const act = (actor: string, label: string, sql: string): Promise<number> =>
  runSql(pool, actor, label, sql);

interface Reply<T> {
  status: number;
  body: T;
}

async function call<T = { error: string }>(
  method: 'GET' | 'POST',
  url: string,
  payload?: object,
  authorization = `Bearer ${token}`,
): Promise<Reply<T>> {
  const reply = await server.inject({
    method,
    url,
    headers: { authorization },
    ...(payload && { payload }),
  });
  return { status: reply.statusCode, body: reply.json<T>() };
}

async function preview(id: number): Promise<PreviewView> {
  const { status, body } = await call<PreviewView>('POST', `/api/actions/${id}/plan`);
  expect(status).toBe(200);
  return body;
}

/** What the page sends back after a person has decided. */
function approval(view: PreviewView, answers: object = {}): object {
  return {
    fingerprint: view.fingerprint,
    items: view.questions.flatMap(({ itemIds }) => itemIds),
    answers,
    actor: 'asha',
  };
}

type ApplyReply = Reply<{ result: ResultView; preview?: PreviewView }>;

const applyIt = (id: number, body: object): Promise<ApplyReply> =>
  call('POST', `/api/actions/${id}/apply`, body);

async function prices(): Promise<number[]> {
  const { rows } = await pool.query<{ price: number }>(
    'select price::float8 as price from products order by id',
  );
  return rows.map(({ price }) => price);
}

/** Rahul sets a wrong price, and an order copies it. */
async function wrongPrice(): Promise<number> {
  const id = await act('rahul', 'Wrong price', 'update products set price = 99');
  await act('shop', 'Order', placeOrder(1, 1));
  return id;
}

describe('who gets in', () => {
  it('refuses every API path without the right token, and says nothing about the database', async () => {
    const id = await wrongPrice();
    for (const authorization of ['', 'Bearer ', `Bearer ${token}x`, `Basic ${token}`, token]) {
      for (const [method, url] of [
        ['GET', '/api/actions'],
        ['GET', `/api/actions/${id}`],
        ['POST', `/api/actions/${id}/plan`],
        ['POST', `/api/actions/${id}/apply`],
        ['GET', '/api/rules'],
        ['POST', '/api/rules'],
        ['POST', '/api/rules/1/approve'],
        ['POST', '/api/rules/1/reject'],
        ['GET', '/api/nothing'],
      ] as const) {
        const reply = await call(method, url, method === 'POST' ? {} : undefined, authorization);
        expect(reply, `${method} ${url} with '${authorization}'`).toEqual({
          status: 401,
          body: { error: 'The access token is missing or wrong.' },
        });
      }
    }
  });

  it('will not start with a token that is easy to guess', async () => {
    await expect(createServer(pool, { token: 'secret', webRoot: 'packages/web' })).rejects.toThrow(
      'at least 16 characters',
    );
  });

  it('serves the page to anyone, and does not let other sites use it', async () => {
    const page = await server.inject({ url: '/' });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.headers['content-security-policy']).toContain("default-src 'self'");
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    const list = await server.inject({
      url: '/api/actions',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(list.headers['cache-control']).toBe('no-store');
    expect(list.headers['access-control-allow-origin']).toBeUndefined();
    // These are outside the served folder.
    for (const url of ['/../../tsconfig.base.json', '/..%2f..%2ftsconfig.base.json']) {
      expect((await server.inject({ url })).statusCode).toBeGreaterThanOrEqual(400);
    }
  });
});

describe('actions', () => {
  it('lists them in plain words, a page at a time', async () => {
    const mistake = await wrongPrice();
    const all = await call<ActionList>('GET', '/api/actions');
    expect(all.body.more).toBe(false);
    expect(all.body.actions[1]).toMatchObject({
      id: mistake,
      label: 'Wrong price',
      actor: 'rahul',
      changes: '2 products changed',
      undone: null,
    });

    const first = await call<ActionList>('GET', '/api/actions?limit=1');
    expect(first.body).toMatchObject({ more: true, actions: [{ label: 'Order' }] });
    const before = first.body.actions[0]?.id ?? 0;
    const second = await call<ActionList>('GET', `/api/actions?limit=1&before=${before}`);
    expect(second.body).toMatchObject({ more: true, actions: [{ id: mistake }] });

    const some = await call<ActionList>('GET', '/api/actions?actor=rahul');
    expect(some.body.actions.map(({ id }) => id)).toEqual([mistake]);
  });

  it('shows one, with every row', async () => {
    const id = await wrongPrice();
    const { status, body } = await call<object>('GET', `/api/actions/${id}`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ id, rows: [{ changed: ['price'] }, { changed: ['price'] }] });
    expect(await call('GET', '/api/actions/999')).toEqual({
      status: 404,
      body: { error: 'There is no action 999' },
    });
  });

  it('refuses requests that make no sense', async () => {
    for (const url of [
      '/api/actions/0',
      '/api/actions/one',
      '/api/actions/99999999999999999999',
      '/api/actions?limit=0',
      '/api/actions?limit=9999',
      '/api/actions?before=x',
      '/api/actions?sort=asc',
    ]) {
      expect((await call('GET', url)).status, url).toBe(400);
    }
    expect((await call('GET', '/api/nothing')).status).toBe(404);
  });
});

describe('undo', () => {
  it('previews without changing anything, then undoes what was approved', async () => {
    const id = await wrongPrice();
    const view = await preview(id);
    expect(view.changes[0]).toMatchObject({
      text: '2 products: price goes back to the old value',
      rows: [{ name: 'Red shoe', now: '99.00', undone: '10.00' }, { name: 'Blue shoe' }],
    });
    expect(view.questions).toMatchObject([
      {
        id: 'q1',
        title: '1 order copied the wrong value into unit price',
        // An order has no name of its own, so it is named after its customer and product.
        rows: [{ key: 'id 1', name: 'asha@example.test, Red shoe' }],
      },
    ]);
    expect(await prices()).toEqual([99, 99]);

    const { status, body } = await applyIt(id, approval(view, { q1: 'restore' }));
    expect(status).toBe(200);
    expect(body.result).toMatchObject({
      status: 'applied',
      done: [
        '2 products: price went back to the old value',
        '1 order: unit price went back to the old value',
      ],
      left: [],
    });
    expect(await prices()).toEqual([10, 20]);
    const { rows } = await pool.query('select unit_price::float8 as price from orders');
    expect(rows).toEqual([{ price: 10 }]);

    const list = await call<ActionList>('GET', '/api/actions');
    expect(list.body.actions[0]).toMatchObject({ actor: 'asha', source: 'unwind' });
    expect(list.body.actions.find((action) => action.id === id)?.undone).toBe(
      `Undone by action ${body.result.undoActionId}.`,
    );
    expect((await preview(id)).alreadyUndone).toBe(true);
    expect(await applyIt(id, approval(view))).toMatchObject({
      status: 409,
      body: { result: { status: 'already_undone' } },
    });
  });

  it('names orders after a customer who is gone too', async () => {
    await act('shop', 'Order', placeOrder(1, 2));
    const id = await act('rahul', 'Delete', 'delete from customers where id = 1');
    const rows = (await preview(id)).changes.flatMap((line) => line.rows.map(({ name }) => name));
    expect(rows).toEqual(['asha@example.test', 'asha@example.test, Blue shoe']);
  });

  it('leaves out names from tables that the user may not read', async () => {
    await pool.query(await readFile('demo/roles.sql', 'utf8'));
    await pool.query(`
      create table couriers (id int primary key, name text);
      insert into couriers values (1, 'Hidden courier');
      alter table orders add courier_id int default 1 references couriers (id)`);
    await track(pool, 'orders');
    const id = await wrongPrice();
    const limited = connectAs(shop, 'unwind_web');
    const other = await createServer(limited, { token, webRoot: 'packages/web' });
    try {
      const reply = await other.inject({
        method: 'POST',
        url: `/api/actions/${id}/plan`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(reply.statusCode).toBe(200);
      const [question] = reply.json<PreviewView>().questions;
      expect(question?.rows[0]?.name).toBe('asha@example.test, Red shoe');
    } finally {
      await other.close();
      await limited.end();
    }
  });

  it('changes nothing and sends a new preview if something changed meanwhile', async () => {
    const id = await wrongPrice();
    const old = await preview(id);
    await act('priya', 'New price', 'update products set price = 15 where id = 1');
    const { status, body } = await applyIt(id, approval(old));
    expect(status).toBe(409);
    expect(body.result).toMatchObject({ status: 'stale', undoActionId: null });
    expect(body.preview?.questions[0]).toMatchObject({
      title: '1 product: price was set again later by priya',
      rows: [{ name: 'Red shoe', by: 'priya' }],
    });
    expect(await prices()).toEqual([15, 99]);
    expect((await applyIt(id, approval(body.preview ?? old))).status).toBe(200);
  });

  it('leaves alone an order that arrived after the preview, and names it', async () => {
    const id = await wrongPrice();
    const view = await preview(id);
    await act('shop', 'Order', placeOrder(2, 2));
    const { status, body } = await applyIt(id, approval(view));
    expect(status).toBe(200);
    expect(body.result.info.join()).toContain('1 order was saved after the preview');
  });

  it('refuses answers that make no sense, and changes nothing', async () => {
    const id = await wrongPrice();
    const view = await preview(id);
    expect(await applyIt(id, approval(view, { q9: 'restore' }))).toMatchObject({
      status: 422,
      body: { error: 'This plan has no question q9' },
    });
    for (const body of [
      approval(view, { q1: 'maybe' }),
      {},
      { ...approval(view), fingerprint: 7 },
      { ...approval(view), actor: '' },
      { ...approval(view), sql: 'drop table products' },
    ]) {
      expect((await applyIt(id, body)).status).toBe(400);
    }
    expect((await applyIt(999, approval(view))).status).toBe(404);
    expect(await prices()).toEqual([99, 99]);
  });

  it('says why when the database refuses', async () => {
    const id = await wrongPrice();
    const view = await preview(id);
    await pool.query('alter table products add constraint dear check (price > 50) not valid');
    // The table was altered, so every row has become a question.
    const next = await preview(id);
    const answers = Object.fromEntries(next.questions.map((group) => [group.id, 'restore']));
    const { status, body } = await applyIt(id, approval(next, answers));
    expect(status).toBe(409);
    expect(body.result.status).toBe('failed');
    expect(body.result.info.join()).toContain('dear');
    expect((await applyIt(id, approval(view))).status).toBe(409);
    expect(await prices()).toEqual([99, 99]);
  });
});

describe('rules', () => {
  interface Rule {
    id: number;
    status: string;
    createdBy: string | null;
    approvedBy: string | null;
  }
  const list = async (): Promise<Rule[]> =>
    (await call<{ rules: Rule[] }>('GET', '/api/rules')).body.rules;

  it('adds, turns down and approves', async () => {
    const known = await list();
    const added = await call<{ id: number }>('POST', '/api/rules', {
      kind: 'ignore',
      table: 'products',
      column: 'description',
      createdBy: 'asha',
    });
    expect(added.status).toBe(201);
    const { id } = added.body;
    const find = async (): Promise<Rule | undefined> => (await list()).find((r) => r.id === id);
    expect(await list()).toHaveLength(known.length + 1);
    expect(await find()).toMatchObject({ status: 'approved', createdBy: 'asha' });

    expect((await call('POST', `/api/rules/${id}/reject`, {})).status).toBe(200);
    expect(await find()).toMatchObject({ status: 'rejected' });
    expect((await call('POST', `/api/rules/${id}/approve`, { by: 'ben' })).status).toBe(200);
    expect(await find()).toMatchObject({ status: 'approved', approvedBy: 'ben' });
  });

  it('explains what is wrong with a rule', async () => {
    const add = (rule: object): Promise<Reply<{ error: string }>> =>
      call('POST', '/api/rules', rule);
    expect(await add({ kind: 'counter', table: 'products', column: 'name' })).toMatchObject({
      status: 400,
      body: { error: expect.stringContaining('must be a whole number') as string },
    });
    expect((await add({ kind: 'ignore', table: 'nowhere', column: 'x' })).status).toBe(400);
    expect((await add({ kind: 'magic', table: 'products', column: 'name' })).status).toBe(400);
    expect((await add({ kind: 'copy', table: 'orders', column: 'unit_price' })).status).toBe(400);
    expect(await add({ kind: 'counter', table: 'products', column: 'stock' })).toMatchObject({
      status: 409,
      body: { error: 'There is already a rule like this.' },
    });
    const copy = {
      kind: 'copy',
      table: 'orders',
      column: 'quantity',
      sourceTable: 'products',
      sourceColumn: 'stock',
      via: ['product_id'],
    };
    expect((await add(copy)).status).toBe(201);
    expect((await call('POST', '/api/rules/999/approve', {})).status).toBe(400);
  });
});

describe('a database that is not ready', () => {
  it('says what to do', async () => {
    const empty = await createTestDatabase();
    const other = await createServer(empty.pool, { token, webRoot: 'packages/web' });
    try {
      const reply = await other.inject({
        url: '/api/actions',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(reply.statusCode).toBe(503);
      expect(reply.json<{ error: string }>().error).toContain('unwind init');
    } finally {
      await other.close();
      await empty.drop();
    }
  });
});
