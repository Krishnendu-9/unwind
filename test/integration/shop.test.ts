import { randomUUID } from 'node:crypto';
import { createShopServer, setUp } from '@unwind/demo';
import { apply, doctor, listActions, plan } from '@unwind/core';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { connectAs } from '../support/demo.js';

let db: TestDatabase;
/** The shop's own connection, and Unwind's. Neither is an administrator. */
let shop: pg.Pool;
let unwind: pg.Pool;
let server: ReturnType<typeof createShopServer>;

beforeEach(async () => {
  db = await createTestDatabase();
  await setUp(db.pool, randomUUID());
  shop = connectAs(db, 'shop_app');
  unwind = connectAs(db, 'unwind_web');
  server = createShopServer(shop, { unwindUrl: 'http://unwind.test', token: 'the-demo-token' });
});

afterEach(async () => {
  await server.close();
  await shop.end();
  await unwind.end();
  await db.drop();
});

/** Sends a form as the page does, and returns the page that follows. */
async function submit(url: string, fields: Record<string, string> = {}): Promise<string> {
  const reply = await server.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(fields).toString(),
  });
  expect(reply.statusCode, reply.body).toBe(303);
  return (await server.inject({ url: reply.headers.location ?? '' })).body;
}

async function products(): Promise<string[]> {
  const { rows } = await db.pool.query<{ line: string }>(
    "select name || ' ' || price || ' ' || stock as line from products order by id",
  );
  return rows.map(({ line }) => line);
}

const latest = async (): Promise<object | undefined> => (await listActions(unwind))[0];

describe('the demo shop', () => {
  it('starts with a shop that Unwind watches completely', async () => {
    expect((await doctor(db.pool)).healthy).toBe(true);
    const page = await server.inject({ url: '/' });
    expect(page.statusCode).toBe(200);
    for (const text of ['Red shoe', 'asha@example.test', 'http://unwind.test', 'the-demo-token']) {
      expect(page.body).toContain(text);
    }
    // Starting again leaves everything as it is.
    const before = await products();
    await submit('/prices', { category: 'shoes', factor: '2' });
    const changed = await products();
    expect(changed).not.toEqual(before);
    await setUp(db.pool, randomUUID());
    expect(await products()).toEqual(changed);
  });

  it('labels everything with what was done and by whom', async () => {
    expect(await submit('/prices', { category: 'shoes', factor: '10' })).toContain('400.00');
    expect(await latest()).toMatchObject({
      label: 'Change the price of all shoes (×10)',
      actor: 'Rahul',
      source: 'app',
    });
    await submit('/price', { product: '2', price: '42' });
    expect(await latest()).toMatchObject({ label: 'Set the price of Blue shoe', actor: 'Priya' });
    await submit('/stock', { product: '1', quantity: '5' });
    expect(await latest()).toMatchObject({ label: 'Take 5 × Red shoe out of stock' });
    await submit('/orders', { customer: '1', product: '1', quantity: '2' });
    expect(await latest()).toMatchObject({
      label: 'Order 2 × Red shoe',
      actor: 'a customer',
    });
    await submit('/customers/delete', { customer: '1' });
    expect(await latest()).toMatchObject({ label: 'Delete a customer', actor: 'Rahul' });
    expect((await products()).slice(0, 2)).toEqual(['Red shoe 400.00 17', 'Blue shoe 42.00 12']);
  });

  it('refuses an order without enough stock, and reports it', async () => {
    await submit('/stock', { product: '3', quantity: '8' });
    const mistake = (await listActions(unwind))[0]?.id ?? 0;
    const before = await products();
    const page = await submit('/orders', { customer: '1', product: '3', quantity: '1' });
    expect(page).toContain('not enough stock');
    expect(await products()).toEqual(before);
    const { warnings } = await plan(unwind, mistake);
    expect(warnings.find(({ kind }) => kind === 'refused')?.message).toContain('not enough stock');
  });

  it('refuses what makes no sense', async () => {
    for (const [url, fields] of [
      ['/prices', { category: 'shoes', factor: '0' }],
      ['/prices', { category: 'shoes', factor: '1e9' }],
      ['/price', { product: '1', price: '-1' }],
      ['/price', { product: '1; drop table products', price: '1' }],
      ['/orders', { customer: '1', product: '1' }],
      ['/orders', { customer: '99', product: '1', quantity: '1' }],
      ['/stock', { product: '1', quantity: '999' }],
    ] as const) {
      const before = await products();
      expect(await submit(url, fields), url).toContain('role="alert"');
      expect(await products()).toEqual(before);
    }
  });

  it('does not take orders from other websites, and shows text as text', async () => {
    const reply = await server.inject({
      method: 'POST',
      url: '/prices',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'sec-fetch-site': 'cross-site',
      },
      payload: 'category=shoes&factor=10',
    });
    expect(reply.statusCode).toBe(403);
    await db.pool.query("update products set name = '<script>alert(1)</script>' where id = 1");
    const { body } = await server.inject({ url: '/' });
    expect(body).not.toContain('<script>');
    expect(body).toContain('&lt;script&gt;');
  });

  it('plays the story, and an undo by the limited user puts it right', async () => {
    const page = await submit('/story');
    expect(page).toContain('400.00');
    const mistake = (await listActions(unwind)).find(({ label }) => label?.includes('×10'));
    const preview = await plan(unwind, mistake?.id ?? 0);
    expect(preview.groups.map(({ title }) => title)).toEqual([
      '1 product: price was set again later by Priya',
      '3 orders copied the wrong value into unit price',
    ]);
    const [, orders] = preview.groups;
    const result = await apply(unwind, mistake?.id ?? 0, preview, {
      answers: { [orders?.id ?? '']: 'restore' },
      actor: 'tester',
    });
    expect(result.status).toBe('applied');
    expect(await products()).toEqual([
      'Red shoe 40.00 22',
      'Blue shoe 42.00 12',
      'Hiking boot 90.00 8',
      'Sandal 20.00 39',
      'Straw hat 16.00 29',
      'Wool scarf 18.00 21',
    ]);
    const { rows } = await db.pool.query<{ paid: string[] }>(
      'select array_agg(unit_price::text order by id) as paid from orders',
    );
    expect(rows[0]?.paid).toEqual(['15.00', '40.00', '40.00', '18.00', '20.00', '40.00']);
  });

  it('gives each user only what it needs', async () => {
    await expect(shop.query('select from unwind.change')).rejects.toThrow('permission denied');
    await expect(shop.query('drop table orders')).rejects.toThrow('must be owner');
    await expect(unwind.query('delete from unwind.change')).rejects.toThrow('permission denied');
    await expect(unwind.query('drop table orders')).rejects.toThrow('must be owner');
  });
});
