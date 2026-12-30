import { randomUUID } from 'node:crypto';
import { addAccount } from '@unwind/core';
import { createServer, type RequestEntry } from '@unwind/server';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from '../support/actions.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

/** What someone needs who has to keep the server running. */

type Server = Awaited<ReturnType<typeof createServer>>;
type Reply = Awaited<ReturnType<Server['inject']>>;

const token: string = randomUUID();
let shop: TestDatabase;
let server: Server;
let entries: RequestEntry[];
let faults: { message: string; requestId: string }[];

beforeEach(async () => {
  shop = await createDemoShop();
  await addAccount(shop.pool, { name: 'asha', role: 'operator', token });
  await shop.pool.query(
    "insert into products (name, category, price) values ('Red shoe', 'shoes', 10)",
  );
  entries = [];
  faults = [];
  server = await createServer(shop.pool, {
    webRoot: 'packages/web',
    onRequest: (entry) => entries.push(entry),
    onError: ({ message }, requestId) => faults.push({ message, requestId }),
  });
});

afterEach(async () => {
  await server.close();
  await shop.drop();
});

const ask = (url: string, secret: string | null = token, more: object = {}): Promise<Reply> =>
  server.inject({
    url,
    ...(secret !== null && { headers: { authorization: `Bearer ${secret}` } }),
    ...more,
  });

describe('health', () => {
  it('is fine if the process answers, whatever the database does', async () => {
    const broken = new pg.Pool({ host: '127.0.0.1', port: 1 });
    const other = await createServer(broken, { webRoot: 'packages/web' });
    try {
      const health = await other.inject('/healthz');
      expect([health.statusCode, health.json()]).toEqual([200, { status: 'ok' }]);
      const ready = await other.inject('/readyz');
      // Anyone may ask, so it doesn't say why.
      expect([ready.statusCode, ready.json()]).toEqual([503, { status: 'not ready' }]);
    } finally {
      await other.close();
      await broken.end();
    }
  });

  it('says ready only if the database has everything that this version needs', async () => {
    const reply = await server.inject('/readyz');
    expect([reply.statusCode, reply.json()]).toEqual([200, { status: 'ready' }]);
    const empty = await createTestDatabase();
    const other = await createServer(empty.pool, { webRoot: 'packages/web' });
    try {
      expect((await other.inject('/readyz')).statusCode).toBe(503);
    } finally {
      await other.close();
      await empty.drop();
    }
  });

  it('asks the database once for many questions, because anyone may ask', async () => {
    let queries = 0;
    shop.pool.on('acquire', () => (queries += 1));
    const replies = await Promise.all(Array.from({ length: 50 }, () => server.inject('/readyz')));
    expect(new Set(replies.map(({ statusCode }) => statusCode))).toEqual(new Set([200]));
    expect((await server.inject('/readyz')).statusCode).toBe(200);
    expect(queries).toBe(1);
  });
});

describe('metrics', () => {
  const read = async (name: string): Promise<string[]> =>
    (await ask('/metrics')).body.split('\n').filter((line) => line.startsWith(name));

  it('are only for accounts', async () => {
    expect((await ask('/metrics', null)).statusCode).toBe(401);
    expect((await ask('/metrics', 'made-up')).statusCode).toBe(401);
    expect((await ask('/metrics')).headers['content-type']).toContain('text/plain');
  });

  it('count requests by route, and never by what was asked for', async () => {
    const id = await act(shop.pool, 'rahul', 'Wrong', 'update products set price = 99');
    await ask(`/api/actions/${id}`);
    await ask('/api/actions/999');
    await ask('/api/secret-looking-path');
    expect(await read('unwind_http_request_duration_seconds_count')).toEqual(
      expect.arrayContaining([
        'unwind_http_request_duration_seconds_count{method="GET",route="/api/actions/:id",status="200"} 1',
        'unwind_http_request_duration_seconds_count{method="GET",route="/api/actions/:id",status="404"} 1',
      ]),
    );
    expect((await ask('/metrics')).body).not.toContain('secret-looking-path');
  });

  it('show undos, wrong tokens, refusals, and whether the process keeps up', async () => {
    const id = await act(shop.pool, 'rahul', 'Wrong', 'update products set price = 99');
    const view = (await ask(`/api/actions/${id}/plan`, token, { method: 'POST' })).json<{
      fingerprint: string;
    }>();
    const payload = { fingerprint: view.fingerprint, items: [] };
    const undo = `/api/actions/${id}/apply`;
    expect((await ask(undo, token, { method: 'POST', payload })).statusCode).toBe(200);
    expect((await ask(undo, token, { method: 'POST', payload })).statusCode).toBe(409);
    for (let n = 0; n < 11; n++) {
      await ask('/api/me', `wrong ${n}`, { remoteAddress: '192.0.2.1' });
    }
    expect(await read('unwind_undos_total')).toEqual([
      'unwind_undos_total{result="applied"} 1',
      'unwind_undos_total{result="already_undone"} 1',
    ]);
    expect(await read('unwind_wrong_tokens_total')).toEqual(['unwind_wrong_tokens_total 10']);
    expect(await read('unwind_refused_requests_total')).toEqual([
      'unwind_refused_requests_total{reason="wrong tokens"} 1',
    ]);
    expect(await read('unwind_queue_running')).toEqual(['unwind_queue_running 0']);
    expect(await read('unwind_queue_waiting')).toEqual(['unwind_queue_waiting 0']);
    expect(await read('nodejs_eventloop_lag_p99_seconds')).toHaveLength(1);
  });

  it('are separate for two servers in one process', async () => {
    const other = await createServer(shop.pool, { webRoot: 'packages/web' });
    try {
      await ask('/api/me');
      const reply = await other.inject({
        url: '/metrics',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(reply.body).not.toContain('route="/api/me"');
    } finally {
      await other.close();
    }
  });
});

describe('the log of requests', () => {
  it('has one entry for each, with who asked, and never a token', async () => {
    const reply = await ask('/api/actions?actor=someone', token, { remoteAddress: '192.0.2.9' });
    await ask('/api/me', 'made-up');
    expect(entries).toEqual([
      {
        requestId: reply.headers['x-request-id'],
        method: 'GET',
        route: '/api/actions',
        status: 200,
        ms: expect.any(Number) as number,
        address: '192.0.2.9',
        account: 'asha',
      },
      expect.objectContaining({ status: 401, account: null }),
    ]);
    expect(entries[0]?.requestId).not.toBe(entries[1]?.requestId);
    expect(JSON.stringify(entries)).not.toMatch(new RegExp(`${token}|made-up|someone`));
  });

  it('can be found again from an error, and nobody can choose the number', async () => {
    await shop.pool.query('alter table unwind.action rename column label to gone');
    const reply = await ask('/api/actions', token, {
      headers: { authorization: `Bearer ${token}`, 'x-request-id': 'chosen\nby me' },
    });
    expect(reply.statusCode).toBeGreaterThanOrEqual(400);
    await shop.pool.query('drop table unwind.account cascade');
    const broken = await ask('/api/me');
    expect(broken.statusCode).toBe(503);
    const { requestId } = broken.json<{ requestId: string }>();
    expect(requestId).toMatch(/^[\w-]{36}$/);
    expect(broken.headers['x-request-id']).toBe(requestId);
    expect(faults.at(-1)?.requestId).toBe(requestId);
    expect(entries.map((entry) => entry.requestId)).not.toContain('chosen\nby me');
  });
});
