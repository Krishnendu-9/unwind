import { readFile } from 'node:fs/promises';
import { install, track } from '@unwind/core';
import pg from 'pg';
import { createTestDatabase, type TestDatabase } from './database.js';

/** Creates the demo shop from demo/, with its tables tracked and its rules approved. */
export async function createDemoShop(): Promise<TestDatabase> {
  const db = await createTestDatabase();
  await createShopTables(db.pool);
  await trackShop(db.pool);
  return db;
}

export async function createShopTables(pool: pg.Pool): Promise<void> {
  await pool.query(await readFile('demo/schema.sql', 'utf8'));
}

export async function trackShop(pool: pg.Pool): Promise<void> {
  await install(pool);
  for (const table of ['products', 'customers', 'orders']) {
    await track(pool, table);
  }
  await pool.query(await readFile('demo/rules.sql', 'utf8'));
}

/** Connects to a database as one of the users from demo/roles.sql. */
export function connectAs({ url }: TestDatabase, name: string): pg.Pool {
  const address = new URL(url);
  address.username = name;
  address.password = name;
  return new pg.Pool({ connectionString: address.href });
}
