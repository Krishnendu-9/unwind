import { randomUUID } from 'node:crypto';
import {
  addAccount,
  describeError,
  findAccount,
  hasAccounts,
  listAccounts,
  removeAccount,
  renewAccount,
  type PreviewView,
  type Role,
} from '@unwind/core';
import { createServer } from '../support/contract.js';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from '../support/actions.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

let shop: TestDatabase;
let pool: pg.Pool;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  await pool.query(
    "insert into products (name, category, price, stock) values ('Red shoe', 'shoes', 10, 100)",
  );
});

afterEach(async () => {
  await shop.drop();
});

/** Runs something with the rights of a role. */
async function as<T>(role: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`set local role ${role}`);
    return await work(client);
  } finally {
    await client.query('rollback');
    client.release();
  }
}

describe('accounts', () => {
  it('are found by their token, until they are removed', async () => {
    expect(await hasAccounts(pool)).toBe(false);
    const asha = await addAccount(pool, { name: 'Asha', role: 'operator', createdBy: 'rahul' });
    const ben = await addAccount(pool, { name: 'ben', role: 'viewer' });
    expect(await hasAccounts(pool)).toBe(true);
    const lasting = { expired: false, expiresAt: null, tables: null };
    expect(await findAccount(pool, asha)).toEqual({ name: 'Asha', role: 'operator', ...lasting });
    expect(await findAccount(pool, ben)).toEqual({ name: 'ben', role: 'viewer', ...lasting });
    for (const wrong of ['', 'Asha', `${asha}x`, asha.toLowerCase(), asha.slice(1)]) {
      expect(await findAccount(pool, wrong)).toBeUndefined();
    }
    expect(await listAccounts(pool)).toMatchObject([
      { name: 'Asha', role: 'operator', createdBy: 'rahul' },
      { name: 'ben', role: 'viewer', createdBy: null },
    ]);

    expect(await removeAccount(pool, 'asha')).toBe(true);
    expect(await removeAccount(pool, 'asha')).toBe(false);
    expect(await findAccount(pool, asha)).toBeUndefined();
    expect((await listAccounts(pool)).map(({ name }) => name)).toEqual(['ben']);
    // The same person can get a new token. The old one stays worthless.
    const again = await addAccount(pool, { name: 'Asha', role: 'admin' });
    expect(await findAccount(pool, again)).toEqual({ name: 'Asha', role: 'admin', ...lasting });
    expect(await findAccount(pool, asha)).toBeUndefined();
    await removeAccount(pool, 'Asha');
    await removeAccount(pool, 'ben');
    expect(await hasAccounts(pool)).toBe(false);
  });

  it('have long random tokens, which the database never sees', async () => {
    const tokens = [];
    for (const name of ['a', 'b', 'c']) {
      tokens.push(await addAccount(pool, { name, role: 'viewer' }));
    }
    expect(new Set(tokens).size).toBe(3);
    const { rows } = await pool.query('select * from unwind.account');
    for (const token of tokens) {
      expect(token).toMatch(/^[\w-]{43}$/);
      expect(JSON.stringify(rows)).not.toContain(token);
    }
  });

  it('need a name of their own, a known role and a token that is not easy to guess', async () => {
    await addAccount(pool, { name: 'Asha', role: 'viewer' });
    // Otherwise two people could look the same in the log.
    const twice = addAccount(pool, { name: 'ASHA', role: 'viewer' }).catch(describeError);
    expect(await twice).toContain('already an account');
    for (const name of ['', ' ', ' ben', 'ben ', 'ben\nadmin', 'ben\u202e', 'x'.repeat(101)]) {
      await expect(addAccount(pool, { name, role: 'viewer' }), name).rejects.toThrow('name');
    }
    await expect(addAccount(pool, { name: 'ben', role: 'owner' as Role })).rejects.toThrow('role');
    await expect(
      addAccount(pool, { name: 'ben', role: 'viewer', token: 'a'.repeat(40) }),
    ).rejects.toThrow('easy to guess');
    expect(await listAccounts(pool)).toHaveLength(1);
  });

  it('can run out, and be renewed with a new token', async () => {
    const old = await addAccount(pool, { name: 'Asha', role: 'operator', days: 30 });
    const found = await findAccount(pool, old);
    expect(found).toMatchObject({ name: 'Asha', expired: false });
    const daysLeft = (Date.parse(found?.expiresAt ?? '') - Date.now()) / 86_400_000;
    expect(daysLeft).toBeGreaterThan(29.9);
    expect(daysLeft).toBeLessThan(30.1);
    await pool.query("update unwind.account set expires_at = now() - interval '1 second'");
    expect(await findAccount(pool, old)).toMatchObject({ name: 'Asha', expired: true });
    // Nobody can sign in with it, so the server has to say so when it starts.
    expect(await hasAccounts(pool)).toBe(false);

    const renewed = (await renewAccount(pool, 'asha', { days: 30 })) ?? '';
    expect(renewed).toMatch(/^[\w-]{43}$/);
    expect(await findAccount(pool, old)).toBeUndefined();
    expect(await findAccount(pool, renewed)).toMatchObject({ role: 'operator', expired: false });
    expect(await renewAccount(pool, 'nobody')).toBeUndefined();
    for (const days of [0, -1, 1.5, 4_000]) {
      await expect(addAccount(pool, { name: 'ben', role: 'viewer', days })).rejects.toThrow('days');
      await expect(renewAccount(pool, 'asha', { days })).rejects.toThrow('days');
    }
  });

  it('can only be managed by the owner of the log', async () => {
    await addAccount(pool, { name: 'Asha', role: 'viewer' });
    for (const role of ['unwind_operator', 'unwind_app', 'unwind_ai']) {
      for (const sql of [
        'select * from unwind.account',
        "update unwind.account set role = 'admin'",
        'delete from unwind.account',
        "insert into unwind.account (name, role, token_hash) values ('eve', 'admin', sha256('x'))",
      ]) {
        await expect(as(role, (client) => client.query(sql))).rejects.toThrow('permission denied');
      }
    }
    const find = "select * from unwind.find_account(sha256('x'))";
    await expect(as('unwind_operator', (client) => client.query(find))).resolves.toMatchObject({
      rows: [],
    });
    for (const role of ['unwind_app', 'unwind_ai']) {
      await expect(as(role, (client) => client.query(find))).rejects.toThrow('permission denied');
    }
    await as('unwind_owner', (client) => client.query("update unwind.account set role = 'admin'"));
  });
});

describe('what an account may do on the server', () => {
  let server: Awaited<ReturnType<typeof createServer>>;
  let mistake: number;
  const tokens = new Map<Role, string>();

  beforeEach(async () => {
    server = await createServer(pool, { webRoot: 'packages/web' });
    for (const [name, role] of [
      ['Vera', 'viewer'],
      ['Omar', 'operator'],
      ['Ada', 'admin'],
    ] as const) {
      tokens.set(role, await addAccount(pool, { name, role }));
    }
    mistake = await act(pool, 'rahul', 'Wrong price', 'update products set price = 99');
  });

  afterEach(async () => {
    await server.close();
  });

  type Body = Partial<PreviewView> & { error?: string; id?: number; rules?: object[] };

  async function ask(
    role: Role,
    method: 'GET' | 'POST',
    path: string,
    payload?: object,
  ): Promise<{ status: number; body: Body }> {
    const reply = await server.inject({
      method,
      url: `/api${path}`,
      headers: { authorization: `Bearer ${tokens.get(role) ?? ''}` },
      ...(payload && { payload }),
    });
    return { status: reply.statusCode, body: reply.json<Body>() };
  }
  const approval = async (role: Role): Promise<object> => {
    const { body } = await ask(role, 'POST', `/actions/${mistake}/plan`);
    return {
      fingerprint: body.fingerprint,
      items: body.questions?.flatMap(({ itemIds }) => itemIds),
    };
  };
  const price = async (): Promise<unknown> =>
    (await pool.query('select price::float8 as price from products')).rows;

  it('depends on its role', async () => {
    const rule = { kind: 'ignore', table: 'products', column: 'description' };
    const body = await approval('viewer');
    const requests = [
      ['viewer', 'GET', '/me', undefined],
      ['viewer', 'GET', '/actions', undefined],
      ['viewer', 'GET', `/actions/${mistake}`, undefined],
      ['viewer', 'POST', `/actions/${mistake}/plan`, undefined],
      ['viewer', 'GET', '/rules', undefined],
      ['admin', 'POST', '/rules', rule],
      ['admin', 'POST', '/rules/1/reject', {}],
      ['admin', 'POST', '/rules/1/approve', {}],
      ['operator', 'POST', `/actions/${mistake}/apply`, body],
    ] as const;
    const order: Role[] = ['viewer', 'operator', 'admin'];
    for (const [least, method, path, payload] of requests) {
      for (const role of order.slice(0, order.indexOf(least))) {
        const refused = await ask(role, method, path, payload);
        expect(refused.status, `${role} ${method} ${path}`).toBe(403);
        expect(refused.body.error).toContain(`role ${role}`);
      }
      const { status } = await ask(least, method, path, payload);
      expect([200, 201], `${least} ${method} ${path}: ${status}`).toContain(status);
    }
    expect(await price()).toEqual([{ price: 10 }]);
  });

  it('is written down under its own name, and nobody can choose another', async () => {
    const body = await approval('operator');
    const path = `/actions/${mistake}/apply`;
    expect((await ask('operator', 'POST', path, { ...body, actor: 'Ada' })).status).toBe(400);
    expect((await ask('operator', 'POST', path, body)).status).toBe(200);
    const { rows } = await pool.query(
      `select a.actor, r.requested_by from unwind.action a
       join unwind.undo_run r on r.undo_action_id = a.id`,
    );
    expect(rows).toEqual([{ actor: 'Omar', requested_by: 'Omar' }]);

    const rule = { kind: 'ignore', table: 'products', column: 'description' };
    const forged = await ask('admin', 'POST', '/rules', { ...rule, createdBy: 'Omar' });
    expect(forged.status).toBe(400);
    const { body: added } = await ask('admin', 'POST', '/rules', rule);
    await ask('admin', 'POST', `/rules/${added.id ?? 0}/reject`, {});
    const approve = `/rules/${added.id ?? 0}/approve`;
    expect((await ask('admin', 'POST', approve, { by: 'Omar' })).status).toBe(400);
    expect((await ask('admin', 'POST', approve)).status).toBe(200);
    const { body: list } = await ask('admin', 'GET', '/rules');
    expect(list.rules).toContainEqual(
      expect.objectContaining({ id: added.id, createdBy: 'Ada', approvedBy: 'Ada' }),
    );
  });

  it('ends the moment the account is removed', async () => {
    expect((await ask('admin', 'GET', '/me')).body).toEqual({
      name: 'Ada',
      role: 'admin',
      expiresAt: null,
      tables: null,
    });
    await removeAccount(pool, 'Ada');
    expect((await ask('admin', 'GET', '/me')).status).toBe(401);
  });

  it('ends when its time is over, without keeping others in the same office out', async () => {
    await pool.query("update unwind.account set expires_at = now() where name = 'Ada'");
    // A forgotten program can go on asking for days.
    for (let n = 0; n < 15; n++) {
      const { status, body } = await ask('admin', 'GET', '/me');
      expect(status).toBe(401);
      expect(body.error).toContain('has run out');
    }
    expect((await ask('viewer', 'GET', '/me')).status).toBe(200);
  });

  it('cannot be found out by guessing many tokens at the same moment', async () => {
    const right = tokens.get('admin') ?? '';
    const guess = async (token: string): Promise<number> => {
      const reply = await server.inject({
        url: '/api/me',
        headers: { authorization: `Bearer ${token}` },
      });
      return reply.statusCode;
    };
    const wrong = Array.from({ length: 200 }, () => randomUUID());
    const statuses = await Promise.all([...wrong, right].map(guess));
    expect(statuses.filter((status) => status === 401)).toHaveLength(10);
    expect(statuses.at(-1)).toBe(429);
  });

  it('is not slowed down by many requests of its own at the same moment', async () => {
    const replies = await Promise.all(
      Array.from({ length: 40 }, async () => (await ask('viewer', 'GET', '/me')).status),
    );
    expect(new Set(replies)).toEqual(new Set([200]));
  });

  it('is not mistaken for a guess if many people arrive at the same moment', async () => {
    const people = await Promise.all(
      Array.from({ length: 40 }, (_, n) =>
        addAccount(pool, { name: `person ${n}`, role: 'viewer' }),
      ),
    );
    const visit = async (token: string): Promise<number> => {
      const reply = await server.inject({
        url: '/api/me',
        headers: { authorization: `Bearer ${token}` },
      });
      return reply.statusCode;
    };
    // They share one address, as in an office. One of them mistyped the token.
    const statuses = await Promise.all([randomUUID(), ...people].map(visit));
    expect(statuses).toEqual([401, ...people.map(() => 200)]);
  });

  it('is not used up by a database that cannot be reached for a moment', async () => {
    await pool.query('alter function unwind.find_account(bytea) rename to gone');
    for (let n = 0; n < 12; n++) {
      expect((await ask('viewer', 'GET', '/me')).status).toBe(503);
    }
    await pool.query('alter function unwind.gone(bytea) rename to find_account');
    expect((await ask('viewer', 'GET', '/me')).status).toBe(200);
  });
});
