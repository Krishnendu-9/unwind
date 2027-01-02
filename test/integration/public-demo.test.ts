import { randomUUID } from 'node:crypto';
import { createShopServer, startOver } from '@unwind/demo';
import { apply, listActions, plan, verifyLog } from '@unwind/core';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';

/** The demo on the internet: many visitors share one shop, and it is made new every hour. */

let admin: pg.Pool;
let shop: pg.Pool;
let unwind: pg.Pool;
let names: { database: string; template: string; token: string };
let server: ReturnType<typeof createShopServer>;

beforeEach(async () => {
  const id = randomUUID().replaceAll('-', '');
  names = { database: `shop_${id}`, template: `shop_new_${id}`, token: randomUUID() };
  admin = new pg.Pool({ connectionString: inject('adminUrl') });
  const as = (user: string): pg.Pool => {
    const url = new URL(inject('adminUrl'));
    Object.assign(url, { pathname: `/${names.database}`, username: user, password: user });
    const pool = new pg.Pool({ connectionString: url.href });
    // Starting over ends these connections.
    pool.on('error', () => undefined);
    return pool;
  };
  await startOver(admin, names);
  shop = as('shop_app');
  unwind = as('unwind_web');
  server = createShopServer(shop, {
    unwindUrl: 'http://unwind.test',
    token: names.token,
    visitors: { proxy: '127.0.0.1', changesPerMinute: 5, changes: 12 },
  });
});

afterEach(async () => {
  await server.close();
  await shop.end();
  await unwind.end();
  for (const name of [names.database, names.template]) {
    await admin.query(`drop database if exists ${pg.escapeIdentifier(name)} with (force)`);
  }
  await admin.end();
});

const look = async (): Promise<string> => (await server.inject({ url: '/' })).body;

/** Makes all games more expensive, as somebody with this address. Returns the page that follows. */
async function change(address: string): Promise<string> {
  const reply = await server.inject({
    method: 'POST',
    url: '/prices',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-forwarded-for': address,
    },
    payload: 'category=games&factor=1.1',
  });
  expect(reply.statusCode).toBe(303);
  return look();
}

const prices = async (): Promise<unknown> =>
  (await shop.query('select id, price from products order by id')).rows;
const countActions = async (): Promise<number> => (await listActions(unwind, { limit: 99 })).length;

describe('starting over', () => {
  it('gives a new shop, whatever the visitors did to the old one', async () => {
    const before = await prices();
    const actions = await countActions();
    await change('192.0.2.1');
    await shop.query('delete from customers');
    expect(await prices()).not.toEqual(before);

    // Somebody is in the middle of something.
    const client = await shop.connect();
    client.on('error', () => undefined);
    await client.query('begin; update products set price = 1');
    await startOver(admin, names);
    await expect(client.query('select 1')).rejects.toThrow();
    client.release(true);

    expect(await prices()).toEqual(before);
    expect(await countActions()).toBe(actions);
    expect((await verifyLog(unwind)).problems).toEqual([]);
    // Unwind works there as before.
    await change('192.0.2.1');
    const [mistake] = await listActions(unwind);
    const id = mistake?.id ?? 0;
    expect(await apply(unwind, id, await plan(unwind, id))).toMatchObject({ status: 'applied' });
    expect(await prices()).toEqual(before);
  });

  it('makes the template again if it was only half done', async () => {
    await admin.query(`drop database ${pg.escapeIdentifier(names.template)}`);
    await admin.query(`create database ${pg.escapeIdentifier(`${names.template}_unfinished`)}`);
    await startOver(admin, names);
    expect(await prices()).toHaveLength(12);
    const { rows } = await admin.query('select from pg_database where datname like $1', [
      `${names.template}%`,
    ]);
    expect(rows).toHaveLength(1);
  });

  it('starts the story from the beginning on the page too', async () => {
    const first = await look();
    expect(await change('192.0.2.1')).not.toBe(first);
    await startOver(admin, names);
    expect(await look()).toBe(first);
  });
});

describe('a visitor who does too much', () => {
  it('has to wait, and the others do not', async () => {
    for (let n = 0; n < 5; n++) {
      expect(await change('192.0.2.1')).toContain('Change the price of all games');
    }
    const actions = await countActions();
    expect(await change('192.0.2.1')).toContain('Wait a minute');
    expect(await countActions()).toBe(actions);
    expect(await change('192.0.2.2')).toContain('Change the price of all games');
  });

  it('cannot fill the database, not even with many addresses', async () => {
    for (let n = 0; n < 12; n++) {
      await change(`192.0.2.${n}`);
    }
    const actions = await countActions();
    expect(await change('192.0.2.99')).toContain('a new one opens');
    expect(await countActions()).toBe(actions);
    await startOver(admin, names);
    await look();
    expect(await change('192.0.2.99')).toContain('Change the price of all games');
  });
});
