import { readFile } from 'node:fs/promises';
import { install, track } from '@unwind/core';
import { createTestDatabase, type TestDatabase } from './database.js';

/** Creates the demo shop from demo/, with its tables tracked and its rules approved. */
export async function createDemoShop(): Promise<TestDatabase> {
  const db = await createTestDatabase();
  await db.pool.query(await readFile('demo/schema.sql', 'utf8'));
  await install(db.pool);
  for (const table of ['products', 'customers', 'orders']) {
    await track(db.pool, table);
  }
  await db.pool.query(await readFile('demo/rules.sql', 'utf8'));
  return db;
}
