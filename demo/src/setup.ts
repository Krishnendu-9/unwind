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

  await runAction(pool, { label: 'Add the first products', actor: 'an assistant' }, (tx) =>
    tx.query(`
      insert into products (name, category, price, stock) values
        ('GTA VI', 'games', 80, 25), ('GTA Vice City', 'games', 15, 12),
        ('Red Dead Redemption 2', 'games', 40, 8), ('Minecraft', 'games', 30, 40),
        ('EA Sports FC 26', 'games', 60, 35), ('God of War Ragnarök', 'games', 50, 18),
        ('PS5', 'consoles', 500, 30), ('Xbox Series X', 'consoles', 480, 14),
        ('Nintendo Switch 2', 'consoles', 450, 20),
        ('DualSense controller', 'accessories', 70, 22),
        ('Xbox controller', 'accessories', 60, 26), ('Gaming headset', 'accessories', 90, 16)`),
  );
  await runAction(pool, { label: 'New customers', actor: 'Shop' }, (tx) =>
    tx.query(`
      insert into customers (email) values
        ('asha@example.test'), ('ben@example.test'), ('chen@example.test'), ('dana@example.test')`),
  );
  await placeOrder(pool, { customer: 1, product: 7, quantity: 1 });
  await placeOrder(pool, { customer: 2, product: 1, quantity: 1 });
}
