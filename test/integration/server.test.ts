import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { addAccount, addRule, track, type PreviewView, type ResultView } from '@unwind/core';
import type { ActionList } from '@unwind/server';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act as runSql, placeOrder } from '../support/actions.js';
import { createServer } from '../support/contract.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { connectAs, createDemoShop } from '../support/demo.js';

type Server = Awaited<ReturnType<typeof createServer>>;

const token: string = randomUUID();
let shop: TestDatabase;
let pool: pg.Pool;
let server: Server;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  await addAccount(pool, { name: 'asha', role: 'admin', token });
  server = await createServer(pool, { webRoot: 'packages/web' });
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

const SLEEPING = `from pg_stat_activity
  where datname = current_database() and wait_event = 'PgSleep'`;

/** From now on, whoever plans anything has to wait this long in the middle of it. */
const makeSlow = async (seconds: number): Promise<void> => {
  await pool.query(`create or replace function unwind.sees_all_rows(p_oid oid) returns boolean
    language plpgsql as $$ begin perform pg_sleep(${seconds}); return true; end $$`);
};
const countSleeping = async (): Promise<number> =>
  (await pool.query(`select ${SLEEPING}`)).rows.length;
/** Much shorter than the previews below take, and long enough for a busy computer. */
const soon = { timeout: 20_000 };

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
          body: { error: 'This access token is not right.' },
        });
      }
    }
  });

  it('will not let anyone have a token that is easy to guess', async () => {
    const add = (weak: string): Promise<string> =>
      addAccount(pool, { name: 'ben', role: 'viewer', token: weak });
    await expect(add('secret')).rejects.toThrow('at least 16 characters');
    await expect(add('a'.repeat(40))).rejects.toThrow('easy to guess');
  });

  it('serves the page to anyone, and does not let other sites use it', async () => {
    const page = await server.inject({ url: '/' });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.headers['content-security-policy']).toContain("default-src 'self'");
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(page.headers).toMatchObject({
      'x-content-type-options': 'nosniff',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-resource-policy': 'same-origin',
    });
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

describe('too many requests', () => {
  /** A server that remembers what it reported. */
  async function listen(
    options: object,
    use: (
      ask: (address: string, authorization: string, headers?: object) => Promise<LightReply>,
      reports: string[],
    ) => Promise<void>,
  ): Promise<void> {
    const reports: string[] = [];
    const other = await createServer(pool, {
      webRoot: 'packages/web',
      onWarning: (text) => reports.push(text),
      ...options,
    });
    try {
      await use(
        (remoteAddress, authorization, headers = {}) =>
          other.inject({
            url: '/api/rules',
            remoteAddress,
            headers: { authorization, ...headers },
          }),
        reports,
      );
    } finally {
      await other.close();
    }
  }
  type LightReply = Awaited<ReturnType<Server['inject']>>;
  const right = `Bearer ${token}`;

  it('stops an address that guesses the token, and says so once', async () => {
    await listen({}, async (ask, reports) => {
      for (let n = 0; n < 10; n++) {
        expect((await ask('192.0.2.1', `Bearer guess ${n}`)).statusCode).toBe(401);
      }
      // Even the right token, because otherwise a guesser would find out that it is right.
      for (const authorization of ['Bearer another guess', right, '']) {
        const reply = await ask('192.0.2.1', authorization);
        expect(reply.statusCode).toBe(429);
        expect(reply.json<{ error: string }>().error).toContain('Too many wrong access tokens');
        const seconds = Number(reply.headers['retry-after']);
        expect(seconds).toBeGreaterThan(0);
        expect(seconds).toBeLessThanOrEqual(60);
      }
      expect((await ask('192.0.2.2', right)).statusCode).toBe(200);

      expect(reports).toEqual([
        'A wrong access token came from 192.0.2.1.',
        '10 wrong access tokens came from 192.0.2.1 within a minute. Its requests are refused for now.',
      ]);
    });
  });

  it('does not count requests without a token, which any web site can make a browser send', async () => {
    await listen({}, async (ask, reports) => {
      for (let n = 0; n < 50; n++) {
        const authorization = ['', 'Bearer ', 'Basic YTpi'][n % 3] ?? '';
        expect((await ask('127.0.0.1', authorization)).statusCode).toBe(401);
      }
      expect((await ask('127.0.0.1', right)).statusCode).toBe(200);
      expect(reports).toEqual([]);
    });
  });

  it('counts a whole IPv6 network as one', async () => {
    await listen({}, async (ask) => {
      for (let n = 1; n <= 10; n++) {
        await ask(`2001:db8:1:2::${n}`, 'Bearer guess');
      }
      expect((await ask('2001:db8:1:2::99', right)).statusCode).toBe(429);
      expect((await ask('2001:db8:1:3::99', right)).statusCode).toBe(200);
    });
  });

  it('believes only a proxy that it was told about who is asking', async () => {
    const proxy = '198.51.100.9';
    const from = (address: string): object => ({ 'x-forwarded-for': address });
    await listen({ proxy }, async (ask, reports) => {
      for (let n = 0; n < 10; n++) {
        // The caller can write anything in front. The proxy adds the real address at the end.
        await ask(proxy, 'Bearer guess', from(`203.0.113.${n}, 192.0.2.1`));
      }
      expect((await ask(proxy, right, from('192.0.2.1'))).statusCode).toBe(429);
      expect((await ask(proxy, right, from('192.0.2.2'))).statusCode).toBe(200);
      expect(reports[0]).toContain('192.0.2.1');

      for (let n = 0; n < 10; n++) {
        await ask('192.0.2.50', 'Bearer guess', from(`203.0.113.${n}`));
      }
      expect((await ask('192.0.2.50', right, from('203.0.113.77'))).statusCode).toBe(429);
    });
  });

  it('never reports a token, and stops reporting if there is too much', async () => {
    await listen({}, async (ask, reports) => {
      for (let n = 0; n < 250; n++) {
        await ask(`10.0.${n}.1`, 'Bearer almost-right');
      }
      expect(reports.join()).not.toContain('almost-right');
      expect(reports).toHaveLength(100);
      expect(reports.at(-1)).toContain('No more of these are listed for a minute');
    });
  });

  it('slows down whoever has the token too, from wherever it is used', async () => {
    await listen({}, async (ask, reports) => {
      const replies = [];
      for (let n = 0; n < 301; n++) {
        replies.push((await ask('192.0.2.1', right)).statusCode);
      }
      expect(replies.slice(0, 300).every((status) => status === 200)).toBe(true);
      expect(replies[300]).toBe(429);
      for (const address of ['192.0.2.1', '192.0.2.2']) {
        const reply = await ask(address, right);
        expect(reply.statusCode).toBe(429);
        expect(reply.json<{ error: string }>().error).toContain(
          'Too many requests from this account',
        );
      }
      // Somebody else in the same office can go on.
      const other = await addAccount(pool, { name: 'ben', role: 'viewer' });
      expect((await ask('192.0.2.1', `Bearer ${other}`)).statusCode).toBe(200);
      expect(reports).toEqual([]);
    });
  });

  it('slows down an address with many accounts', async () => {
    const people = await Promise.all(
      Array.from({ length: 5 }, (_, n) => addAccount(pool, { name: `p${n}`, role: 'viewer' })),
    );
    await listen({}, async (ask) => {
      const statuses: number[] = [];
      for (let n = 0; n < 1_201; n++) {
        const reply = await ask('192.0.2.1', `Bearer ${people[n % people.length] ?? ''}`);
        statuses.push(reply.statusCode);
      }
      expect(new Set(statuses.slice(0, 1_200))).toEqual(new Set([200]));
      expect(statuses.at(-1)).toBe(429);
      expect((await ask('192.0.2.2', right)).statusCode).toBe(200);
    });
  });

  it('does not wait forever for a request that arrives slowly', () => {
    expect(server.server.requestTimeout).toBeGreaterThan(0);
  });
});

describe('large previews', () => {
  // The request is only sent once something waits for the answer, which `await` does here.
  const previewOf = async (id: number, secret = token): Promise<LightReply> =>
    await server.inject({
      method: 'POST',
      url: `/api/actions/${id}/plan`,
      headers: { authorization: `Bearer ${secret}` },
    });
  type LightReply = Awaited<ReturnType<Server['inject']>>;

  /** Each of these can have one preview worked on and five more waiting. */
  let people: string[];
  beforeEach(async () => {
    people = await Promise.all(
      Array.from({ length: 5 }, (_, n) => addAccount(pool, { name: `p${n}`, role: 'viewer' })),
    );
  });
  const crowd = (id: number, size: number): Promise<LightReply>[] =>
    Array.from({ length: size }, (_, n) => previewOf(id, people[n % people.length]));

  /** Asks for the same accounts later, so by then everyone who came before is in the queue. */
  const allArrived = async (): Promise<void> => {
    for (const secret of [token, ...people]) {
      expect((await call('GET', '/api/me', undefined, `Bearer ${secret}`)).status).toBe(200);
    }
  };

  /**
   * Keeps every preview waiting for as long as `during` runs. They ask again and again instead of
   * waiting for a lock, because previews give up on a lock after 5 seconds, and a busy computer can
   * need longer than that for the rest of the test.
   */
  async function whileHeldUp(during: () => Promise<void>): Promise<void> {
    await pool.query(`create or replace function unwind.sees_all_rows(p_oid oid) returns boolean
      language plpgsql as $$ begin
        while not pg_try_advisory_xact_lock_shared(42) loop perform pg_sleep(0.05); end loop;
        return true;
      end $$`);
    const other = await pool.connect();
    try {
      await other.query('select pg_advisory_lock(42)');
      await during();
    } finally {
      await other.query('select pg_advisory_unlock(42)');
      other.release();
    }
  }

  it('wait for each other, and nobody else has to wait for them', async () => {
    const id = await wrongPrice();
    let waiting: Promise<LightReply>[] = [];
    await whileHeldUp(async () => {
      waiting = crowd(id, 22);
      await allArrived();
      const extra = await previewOf(id);
      expect(extra.statusCode).toBe(429);
      expect(extra.json<{ error: string }>().error).toContain('Try again in a few seconds');
      expect(Number(extra.headers['retry-after'])).toBeGreaterThan(0);
      // An undo is as much work as a preview, and one that was turned away changed nothing.
      const undo = await applyIt(id, { fingerprint: 'a'.repeat(64), items: [] });
      expect(undo.status).toBe(429);
      expect((await call('GET', `/api/actions/${id}`)).status).toBe(429);

      expect((await call('GET', '/api/actions')).status).toBe(200);
      expect((await call('GET', '/api/rules')).status).toBe(200);
      expect(await countSleeping()).toBeLessThanOrEqual(2);
    });
    for (const reply of await Promise.all(waiting)) {
      expect(reply.statusCode).toBe(200);
    }
    expect((await previewOf(id)).statusCode).toBe(200);
  });

  it('are dropped if the caller leaves before it is their turn', async () => {
    const id = await wrongPrice();
    const address = await server.listen({ port: 0, host: '127.0.0.1' });
    const visitor = new AbortController();
    let waiting: Promise<LightReply>[] = [];
    await whileHeldUp(async () => {
      // Two that are being worked on, the visitor in the queue, and 19 others behind them.
      waiting = crowd(id, 2);
      await expect.poll(countSleeping, soon).toBe(2);
      const arrived = once(server.server, 'request');
      const left = fetch(`${address}/api/actions/${id}/plan`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        signal: visitor.signal,
      });
      const [, answer] = (await arrived) as [unknown, ServerResponse];
      await allArrived();
      waiting.push(...crowd(id, 19));
      await allArrived();
      expect((await previewOf(id)).statusCode).toBe(429);
      const gone = once(answer, 'close');
      visitor.abort();
      await expect(left).rejects.toThrow('aborted');
      await gone;
      // Now there is one place again, and only one.
      waiting.push(previewOf(id));
      await allArrived();
      expect((await previewOf(id)).statusCode).toBe(429);
    });
    const replies = await Promise.all(waiting);
    expect(replies.map(({ statusCode }) => statusCode)).toEqual(replies.map(() => 200));
  });

  it('of one account leave a place for everybody else', async () => {
    const id = await wrongPrice();
    const view = await preview(id);
    const [viewer] = people;
    let waiting: Promise<LightReply>[] = [];
    await whileHeldUp(async () => {
      waiting = Array.from({ length: 6 }, () => previewOf(id, viewer));
      await allArrived();
      expect((await previewOf(id, viewer)).statusCode).toBe(429);
      await expect.poll(countSleeping, soon).toBe(1);
      // Whoever comes from now on isn't held up. The first one still is, and five more wait for it.
      await makeSlow(0);
      expect((await applyIt(id, approval(view))).status).toBe(200);
      await expect.poll(countSleeping, soon).toBe(1);
    });
    for (const reply of await Promise.all(waiting)) {
      expect(reply.statusCode).toBe(200);
    }
  });

  it('give up if a table stays locked, so that they cannot block the others forever', async () => {
    const id = await wrongPrice();
    const other = await pool.connect();
    try {
      await other.query('begin; lock table products in access exclusive mode');
      const reply = await previewOf(id);
      expect(reply.statusCode).toBe(503);
      expect(reply.json<{ error: string }>().error).toContain('is locked by something else');
    } finally {
      await other.query('rollback');
      other.release();
    }
    expect((await previewOf(id)).statusCode).toBe(200);
  });

  it('are left to the command line if there are too many rows', async () => {
    const id = await wrongPrice();
    const view = await preview(id);
    const small = await createServer(pool, { webRoot: 'packages/web', maxRows: 1 });
    try {
      for (const [method, path, payload] of [
        ['GET', '', undefined],
        ['POST', '/plan', undefined],
        ['POST', '/apply', approval(view)],
      ] as const) {
        const reply = await small.inject({
          method,
          url: `/api/actions/${id}${path}`,
          headers: { authorization: `Bearer ${token}` },
          ...(payload && { payload }),
        });
        expect(reply.statusCode, path).toBe(422);
        expect(reply.json<{ error: string }>().error).toContain(`unwind plan ${id}`);
      }
    } finally {
      await small.close();
    }
    expect(await prices()).toEqual([99, 99]);
  });
});

describe('a preview that takes long', () => {
  const send = (path: string, signal?: AbortSignal, body?: object): Promise<Response> =>
    fetch(path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        ...(body && { 'content-type': 'application/json' }),
      },
      ...(signal && { signal }),
      ...(body && { body: JSON.stringify(body) }),
    });

  it('stops in the database as soon as the caller leaves', async () => {
    const id = await wrongPrice();
    const address = await server.listen({ port: 0, host: '127.0.0.1' });
    await makeSlow(60);
    const visitor = new AbortController();
    const left = send(`${address}/api/actions/${id}/plan`, visitor.signal);
    const gone = expect(left).rejects.toThrow('aborted');
    await expect.poll(countSleeping, soon).toBe(1);
    visitor.abort();
    await gone;
    await expect.poll(countSleeping, soon).toBe(0);
  });

  it('is given up after a while, and says so', async () => {
    const id = await wrongPrice();
    const faults: Error[] = [];
    const other = await createServer(pool, {
      webRoot: 'packages/web',
      previewSeconds: 1,
      onError: (error) => faults.push(error),
    });
    await makeSlow(60);
    try {
      for (const [method, path] of [
        ['POST', '/plan'],
        ['GET', ''],
      ] as const) {
        if (method === 'GET') {
          // Looking at an action doesn't read the tables, so something else has to be slow.
          await pool.query(`alter table unwind.erasure rename to erasure_fast;
            create view unwind.erasure as select e.* from unwind.erasure_fast e, pg_sleep(60)`);
        }
        const reply = await other.inject({
          method,
          url: `/api/actions/${id}${path}`,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(reply.statusCode, path).toBe(503);
        expect(reply.json<{ error: string }>().error).toContain('took longer than 1 second');
        await expect.poll(countSleeping, soon).toBe(0);
      }
      expect(faults).toHaveLength(2);
    } finally {
      await other.close();
    }
  });

  it('does not take the server down if the database ends the connection', async () => {
    const id = await wrongPrice();
    await makeSlow(60);
    const reply = call('POST', `/api/actions/${id}/plan`);
    await expect.poll(countSleeping, soon).toBe(1);
    await pool.query(`select pg_terminate_backend(pid) ${SLEEPING}`);
    expect((await reply).status).toBe(503);
    expect((await call('GET', '/api/me')).status).toBe(200);
  });

  it('is not like an undo, which is finished even if the caller leaves', async () => {
    const id = await wrongPrice();
    const view = await preview(id);
    const address = await server.listen({ port: 0, host: '127.0.0.1' });
    await makeSlow(0.5);
    const visitor = new AbortController();
    const body = approval(view);
    const left = send(`${address}/api/actions/${id}/apply`, visitor.signal, body);
    const gone = expect(left).rejects.toThrow('aborted');
    await expect.poll(countSleeping, soon).toBe(1);
    visitor.abort();
    await gone;
    await expect.poll(prices, soon).toEqual([10, 20]);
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

  it('shows neither redacted values nor a name without the database user behind it', async () => {
    await addRule(pool, { kind: 'redact', table: 'customers', column: 'email' });
    const id = await act('rahul', 'Typo', "update customers set email = 'x@y.test' where id = 1");
    const { body } = await call<object>('GET', `/api/actions/${id}`);
    expect(JSON.stringify(body)).not.toContain('x@y.test');
    expect(body).toMatchObject({ dbUser: 'test', rows: [{ unrecorded: ['email'] }] });
    const list = await call<ActionList>('GET', '/api/actions?limit=1');
    expect(list.body.actions[0]).toMatchObject({ actor: 'rahul', dbUser: 'test' });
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
    const other = await createServer(limited, { webRoot: 'packages/web' });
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
      { ...approval(view), actor: 'ben' },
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

it('explains that hidden rows are in the way of a preview', async () => {
  const id = await wrongPrice();
  await pool.query(await readFile('demo/roles.sql', 'utf8'));
  await pool.query('alter table products enable row level security');
  const limited = connectAs(shop, 'unwind_web');
  const other = await createServer(limited, { webRoot: 'packages/web' });
  try {
    const reply = await other.inject({
      method: 'POST',
      url: `/api/actions/${id}/plan`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(reply.statusCode).toBe(403);
    expect(reply.json<{ error: string }>().error).toContain(
      'Row-level security on public.products',
    );
  } finally {
    await other.close();
    await limited.end();
  }
});

it('refuses to run code of someone with fewer rights', async () => {
  await pool.query(await readFile('demo/roles.sql', 'utf8'));
  await pool.query(`
    do $$ begin create role mallory; exception when duplicate_object or unique_violation then null; end $$;
    create function touch() returns trigger language plpgsql as 'begin return new; end';
    alter function touch() owner to mallory`);
  const id = await wrongPrice();
  await pool.query(
    'create trigger touch before update on products for each row execute function touch()',
  );
  const view = await preview(id);
  expect(JSON.stringify(view)).toContain('function public.touch()');
  const { status, body } = await applyIt(id, approval(view));
  expect(status).toBe(403);
  expect(JSON.stringify(body)).toContain('nobody has approved');
  expect(await prices()).toEqual([99, 99]);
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
    });
    expect(added.status).toBe(201);
    const { id } = added.body;
    const find = async (): Promise<Rule | undefined> => (await list()).find((r) => r.id === id);
    expect(await list()).toHaveLength(known.length + 1);
    expect(await find()).toMatchObject({ status: 'approved', createdBy: 'asha' });

    expect((await call('POST', `/api/rules/${id}/reject`, {})).status).toBe(200);
    expect(await find()).toMatchObject({ status: 'rejected' });
    expect((await call('POST', `/api/rules/${id}/approve`, {})).status).toBe(200);
    expect(await find()).toMatchObject({ status: 'approved', approvedBy: 'asha' });
  });

  it('explains what is wrong with a rule', async () => {
    const add = (rule: object): Promise<Reply<{ error: string }>> =>
      call('POST', '/api/rules', rule);
    expect(await add({ kind: 'counter', table: 'products', column: 'name' })).toMatchObject({
      status: 400,
      body: { error: expect.stringContaining('must be a whole number') as string },
    });
    // PostgreSQL would take the second one for the internal number of a table.
    for (const table of ['nowhere', '0']) {
      expect(await add({ kind: 'ignore', table, column: 'x' })).toMatchObject({
        status: 400,
        body: { error: expect.stringContaining(table) as string },
      });
    }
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
    const first = await call<{ id: number }>('POST', '/api/rules', copy);
    expect(first.status).toBe(201);
    expect((await call('POST', '/api/rules/999/approve', {})).status).toBe(400);
    // Rejected, and then somebody adds the same one again.
    await call('POST', `/api/rules/${first.body.id}/reject`, {});
    expect((await add(copy)).status).toBe(201);
    expect(await call('POST', `/api/rules/${first.body.id}/approve`, {})).toMatchObject({
      status: 409,
      body: { error: 'There is already a rule like this.' },
    });
  });
});

describe('a database that is not ready', () => {
  it.each([
    ['it cannot be reached', (url: URL): unknown => (url.port = '1')],
    ['the password is wrong', (url: URL): unknown => (url.password = 'wrong')],
    ['the database is missing', (url: URL): unknown => (url.pathname = '/missing')],
  ])('tells strangers nothing about it, and the log everything: %s', async (_why, change) => {
    const url = new URL(shop.url);
    change(url);
    const broken = new pg.Pool({ connectionString: url.href });
    const faults: Error[] = [];
    const other = await createServer(broken, {
      webRoot: 'packages/web',
      onError: (error) => faults.push(error),
    });
    try {
      const reply = await other.inject({
        url: '/api/me',
        headers: { authorization: 'Bearer made-up' },
      });
      expect(reply.statusCode).toBe(503);
      expect(reply.json()).toEqual({
        error: 'The database is not available right now. The log of the server says why.',
        requestId: reply.headers['x-request-id'],
      });
      expect(faults).toHaveLength(1);
    } finally {
      await other.close();
      await broken.end();
    }
  });

  it('does not blame a stranger for what is wrong in the database, or quote it', async () => {
    await pool.query('alter table unwind.account rename column name to gone');
    const { status, body } = await call('GET', '/api/me', undefined, 'Bearer made-up');
    expect(status).toBe(503);
    expect(body.error).toBe(
      'The database is not available right now. The log of the server says why.',
    );
  });

  it('explains a missing right to someone who is signed in, and not to a stranger', async () => {
    await pool.query(await readFile('demo/roles.sql', 'utf8'));
    const id = await wrongPrice();
    await pool.query('revoke select on products from unwind_web');
    const limited = connectAs(shop, 'unwind_web');
    const other = await createServer(limited, { webRoot: 'packages/web' });
    const ask = async (secret: string): Promise<string> =>
      (
        await other.inject({
          method: 'POST',
          url: `/api/actions/${id}/plan`,
          headers: { authorization: `Bearer ${secret}` },
        })
      ).body;
    try {
      expect(await ask(token)).toContain('permission denied for table products');
      await pool.query(
        'revoke execute on function unwind.find_account(bytea) from unwind_operator',
      );
      expect(await ask(token)).toContain('The database is not available right now');
    } finally {
      await other.close();
      await limited.end();
    }
  });

  it('says what to do', async () => {
    const empty = await createTestDatabase();
    const other = await createServer(empty.pool, { webRoot: 'packages/web' });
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
