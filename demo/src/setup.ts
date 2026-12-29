import { readFile } from 'node:fs/promises';
import { addAccount, install, runAction, track } from '@unwind/core';
import type { Pool } from 'pg';
import { placeOrder } from './shop.js';

const read = (file: string): Promise<string> =>
  readFile(new URL(`../${file}`, import.meta.url), 'utf8');

/**
 * Creates the shop with Unwind watching it, the first products and two old orders. Needs an
 * administrator. Does nothing if the shop is already there. The token is for the visitor's account.
 */
export async function setUp(pool: Pool, token: string): Promise<void> {
  const { rows } = await pool.query<{ exists: boolean }>(
    "select to_regclass('public.products') is not null as exists",
  );
  if (rows[0]?.exists) {
    return;
  }
  await pool.query(await read('schema.sql'));
  await install(pool);
  for (const table of ['products', 'customers', 'orders']) {
    await track(pool, table);
  }
  await pool.query(await read('rules.sql'));
  await pool.query(await read('roles.sql'));
  await addAccount(pool, { name: 'Visitor', role: 'operator', token });

  await runAction(pool, { label: 'Add the first products', actor: 'Priya' }, (tx) =>
    tx.query(`
      insert into products (name, category, price, stock) values
        ('Red shoe', 'shoes', 40, 25), ('Blue shoe', 'shoes', 45, 12),
        ('Hiking boot', 'shoes', 90, 8), ('Sandal', 'shoes', 20, 40),
        ('Straw hat', 'hats', 15, 30), ('Wool scarf', 'scarves', 18, 22)`),
  );
  await runAction(pool, { label: 'New customers', actor: 'Shop' }, (tx) =>
    tx.query(`
      insert into customers (email) values
        ('asha@example.test'), ('ben@example.test'), ('chen@example.test'), ('dana@example.test')`),
  );
  await placeOrder(pool, { customer: 1, product: 5, quantity: 1 });
  await placeOrder(pool, { customer: 2, product: 1, quantity: 1 });
}
