import {
  addAccount,
  addCompanyAccount,
  changeAccount,
  findCompanyAccount,
  hasAccounts,
  listAccounts,
  removeAccount,
  renewAccount,
} from '@unwind/core';
import type { CompanySignIn } from '@unwind/server';
import type { LightMyRequestResponse } from 'fastify';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from '../support/actions.js';
import { createServer } from '../support/contract.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';
import { CLIENT, startIssuer, type Issuer } from '../support/issuer.js';

const ADDRESS = 'https://unwind.example.test';
const ASHA = { email: 'asha@example.test', email_verified: true };

let shop: TestDatabase;
let pool: pg.Pool;
let issuer: Issuer;
let server: Awaited<ReturnType<typeof createServer>>;
let errors: string[];
let warnings: string[];

async function start(more: Partial<CompanySignIn> = {}): Promise<void> {
  server = await createServer(pool, {
    webRoot: 'packages/web',
    onError: ({ message }) => errors.push(message),
    onWarning: (text) => warnings.push(text),
    companySignIn: {
      issuer: issuer.url,
      clientId: CLIENT.id,
      clientSecret: CLIENT.secret,
      address: ADDRESS,
      ...more,
    },
  });
}

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  issuer = await startIssuer();
  issuer.claims = { ...ASHA };
  errors = [];
  warnings = [];
  await addCompanyAccount(pool, { name: 'Asha', role: 'operator', signIn: 'Asha@Example.test' });
  await start();
});

afterEach(async () => {
  await server.close();
  await issuer.stop();
  await shop.drop();
});

/** Keeps cookies like a browser does, and only sends them to the server under test. */
class Browser {
  readonly cookies = new Map<string, string>();
  /** The cookies as they were set, with everything that protects them. */
  readonly set: string[] = [];

  async open(
    url: string,
    { method = 'GET', headers = {} }: { method?: 'GET' | 'POST'; headers?: object } = {},
  ): Promise<LightMyRequestResponse> {
    const reply = await server.inject({
      method,
      url,
      headers: {
        ...headers,
        cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
      },
    });
    for (const cookie of [reply.headers['set-cookie'] ?? []].flat()) {
      this.set.push(cookie);
      const [, name = '', value = ''] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];
      if (/max-age=0/i.test(cookie)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
    return reply;
  }

  /** Goes to the company's page, and returns the address that it sends the browser back to. */
  async goToCompany(): Promise<string> {
    const away = await this.open('/sign-in/start');
    expect(away.statusCode).toBe(302);
    expect(String(away.headers.location)).toMatch(new RegExp(`^${issuer.url}/authorize`));
    const back = await fetch(String(away.headers.location), { redirect: 'manual' });
    const location = back.headers.get('location') ?? '';
    expect(location).toMatch(new RegExp(`^${ADDRESS}/sign-in/back\\?`));
    return location.slice(ADDRESS.length);
  }

  /** Returns where the browser ends up. */
  async signIn(): Promise<string> {
    const reply = await this.open(await this.goToCompany());
    expect(reply.statusCode).toBe(302);
    return String(reply.headers.location);
  }

  /** A request as the page sends it. */
  async ask(path: string, method: 'GET' | 'POST' = 'GET'): Promise<LightMyRequestResponse> {
    return this.open(path, { method, headers: { 'x-unwind-page': '1' } });
  }
}

describe('signing in with the company', () => {
  it('gives a session in a cookie that no script and no other site can use', async () => {
    const browser = new Browser();
    expect((await browser.open('/sign-in/options')).json()).toEqual({
      company: true,
      signedIn: false,
    });
    expect(await browser.signIn()).toBe('/');
    const session = browser.set.find((cookie) => cookie.startsWith('__Host-unwind=')) ?? '';
    for (const part of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/']) {
      expect(session).toContain(part);
    }
    expect(session).not.toContain('Domain');
    expect((await browser.open('/sign-in/options')).json()).toMatchObject({ signedIn: true });
    expect((await browser.ask('/api/me')).json()).toEqual({
      name: 'Asha',
      role: 'operator',
      expiresAt: null,
      tables: null,
    });
    // Nothing of what the company said has to be kept in the browser.
    expect([...browser.cookies.keys()]).toEqual(['__Host-unwind']);
  });

  it('writes an undo down under the name of the account', async () => {
    await pool.query(
      "insert into products (name, category, price, stock) values ('Shoe', 'shoes', 10, 1)",
    );
    const mistake = await act(pool, 'rahul', 'Wrong', 'update products set price = 99');
    const browser = new Browser();
    await browser.signIn();
    const preview = (await browser.ask(`/api/actions/${mistake}/plan`, 'POST')).json<{
      fingerprint: string;
    }>();
    const reply = await server.inject({
      method: 'POST',
      url: `/api/actions/${mistake}/apply`,
      headers: {
        'x-unwind-page': '1',
        cookie: `__Host-unwind=${browser.cookies.get('__Host-unwind') ?? ''}`,
      },
      payload: { fingerprint: preview.fingerprint, items: [] },
    });
    expect(reply.statusCode).toBe(200);
    const { rows } = await pool.query('select actor from unwind.action order by id desc limit 1');
    expect(rows).toEqual([{ actor: 'Asha' }]);
  });

  it('does nothing for a request that another site could have sent', async () => {
    const browser = new Browser();
    await browser.signIn();
    for (const method of ['GET', 'POST'] as const) {
      const path = method === 'GET' ? '/api/me' : '/api/actions/1/plan';
      const reply = await browser.open(path, { method });
      expect(reply.statusCode).toBe(401);
    }
    expect((await browser.open('/sign-in/out', { method: 'POST' })).statusCode).toBe(403);
    expect((await browser.ask('/api/me')).statusCode).toBe(200);
  });

  it('ends when the person signs out, also for a copy of the cookie', async () => {
    const browser = new Browser();
    await browser.signIn();
    const copy = new Browser();
    copy.cookies.set('__Host-unwind', browser.cookies.get('__Host-unwind') ?? '');
    expect((await copy.ask('/api/me')).statusCode).toBe(200);
    expect((await browser.ask('/sign-in/out', 'POST')).statusCode).toBe(200);
    expect(browser.cookies.size).toBe(0);
    expect((await copy.ask('/api/me')).statusCode).toBe(401);
  });

  it('follows every change of the account at once', async () => {
    const browser = new Browser();
    await browser.signIn();
    await changeAccount(pool, 'Asha', { tables: ['products'] });
    expect((await browser.ask('/api/me')).json()).toMatchObject({ tables: ['public.products'] });
    await removeAccount(pool, 'Asha');
    expect((await browser.ask('/api/me')).statusCode).toBe(401);
  });

  it('lets in nobody who has no account, and tells the owner of the server who tried', async () => {
    issuer.claims = { ...ASHA, email: 'eve@example.test' };
    const browser = new Browser();
    expect(await browser.signIn()).toBe('/#/sign-in/unknown');
    expect(browser.cookies.size).toBe(0);
    expect(warnings.join()).toContain('eve@example.test');
  });

  it.each([
    ['an address that the company has not checked', { ...ASHA, email_verified: false }],
    ['an address that it says nothing about', { email: ASHA.email }],
    ['no address', { email_verified: true }],
    ['an answer to another question', { ...ASHA, nonce: 'something else' }],
    ['an answer for another program', { ...ASHA, aud: 'another' }],
    ['an answer that is too old', { ...ASHA, exp: 1_700_000_000 }],
  ])('does not accept %s', async (_what, claims) => {
    issuer.claims = claims;
    const browser = new Browser();
    expect(await browser.signIn()).toBe('/#/sign-in/failed');
    expect(browser.cookies.size).toBe(0);
  });

  it('does not accept an answer that somebody else signed', async () => {
    issuer.forged = true;
    expect(await new Browser().signIn()).toBe('/#/sign-in/failed');
  });

  it('does not accept an answer that another browser asked for', async () => {
    // Otherwise a link could sign somebody in as the person who made it.
    const link = await new Browser().goToCompany();
    const victim = new Browser();
    expect((await victim.open(link)).headers.location).toBe('/#/sign-in/failed');
    await victim.goToCompany();
    expect((await victim.open(link)).headers.location).toBe('/#/sign-in/failed');
    expect(victim.cookies.size).toBe(0);
    expect(issuer.exchanges).toBe(0);
  });

  it('accepts an answer only once', async () => {
    const browser = new Browser();
    const back = await browser.goToCompany();
    expect((await browser.open(back)).headers.location).toBe('/');
    browser.cookies.clear();
    expect((await browser.open(back)).headers.location).toBe('/#/sign-in/failed');
  });

  it('works again once the company answers again, and so does everything else meanwhile', async () => {
    issuer.broken = true;
    const token = await addAccount(pool, { name: 'Ben', role: 'viewer' });
    const reply = await new Browser().open('/sign-in/start');
    expect(reply.headers.location).toBe('/#/sign-in/failed');
    expect(errors).toHaveLength(1);
    const headers = { authorization: `Bearer ${token}` };
    expect((await server.inject({ url: '/api/me', headers })).statusCode).toBe(200);
    issuer.broken = false;
    expect(await new Browser().signIn()).toBe('/');
  });

  it('limits how often an address can start', async () => {
    const replies = [];
    for (let n = 0; n < 40; n++) {
      replies.push((await server.inject('/sign-in/start')).statusCode);
    }
    expect(replies.filter((status) => status === 302)).toHaveLength(30);
    expect(replies.at(-1)).toBe(429);
  });

  it('can use something else than the address to tell people apart', async () => {
    await server.close();
    await start({ claim: 'oid' });
    await changeAccount(pool, 'Asha', { signIn: '7f3a' });
    issuer.claims = { oid: '7f3a' };
    expect(await new Browser().signIn()).toBe('/');
    issuer.claims = { ...ASHA };
    expect(await new Browser().signIn()).toBe('/#/sign-in/failed');
  });

  it('is not there unless the server was told about it', async () => {
    await server.close();
    server = await createServer(pool, { webRoot: 'packages/web' });
    expect((await server.inject('/sign-in/options')).json()).toEqual({
      company: false,
      signedIn: false,
    });
    expect((await server.inject('/sign-in/start')).statusCode).toBe(404);
  });
});

describe('an account without a token', () => {
  it('is found by what the company calls the person', async () => {
    expect(await hasAccounts(pool)).toBe(true);
    expect(await findCompanyAccount(pool, 'asha@example.TEST')).toMatchObject({ name: 'Asha' });
    expect(await findCompanyAccount(pool, 'asha@example')).toBeUndefined();
    expect(await listAccounts(pool)).toMatchObject([
      { name: 'Asha', signIn: 'Asha@Example.test', hasToken: false },
    ]);
  });

  it('belongs to one person, until it is removed', async () => {
    const again = (): Promise<void> =>
      addCompanyAccount(pool, { name: 'Other', role: 'admin', signIn: 'asha@example.test' });
    await expect(again()).rejects.toThrow();
    await expect(
      addCompanyAccount(pool, { name: 'Ben', role: 'viewer', signIn: ' ' }),
    ).rejects.toThrow('1 to 200 characters');
    await removeAccount(pool, 'Asha');
    await again();
    expect(await findCompanyAccount(pool, 'asha@example.test')).toMatchObject({ name: 'Other' });
  });

  it('can get a token too, and keeps one way to sign in', async () => {
    await expect(changeAccount(pool, 'Asha', { signIn: null })).rejects.toThrow();
    expect(await renewAccount(pool, 'Asha')).toMatch(/^[\w-]{43}$/);
    expect(await changeAccount(pool, 'Asha', { signIn: null })).toBe(true);
    expect(await findCompanyAccount(pool, 'asha@example.test')).toBeUndefined();
    expect(await listAccounts(pool)).toMatchObject([{ signIn: null, hasToken: true }]);
  });
});
