import { randomUUID } from 'node:crypto';
import { install, track } from '@unwind/core';
import pg from 'pg';
import { createTestDatabase, type TestDatabase } from './database.js';

const SHOP_TABLES = ['products', 'customers', 'orders', 'reviews'] as const;

const SHOP_SCHEMA = `
  create table products (
    id int primary key,
    name text not null,
    description text not null default '',
    price numeric(12, 2) not null,
    stock int not null default 0
  );
  create table customers (
    id int primary key,
    email text not null unique
  );
  create table orders (
    id int primary key,
    customer_id int not null references customers (id) on delete cascade,
    product_id int not null references products (id),
    unit_price numeric(12, 2) not null
  );
  create table reviews (
    id int primary key,
    customer_id int references customers (id) on delete set null,
    body text not null
  );
`;

export interface Shop extends TestDatabase {
  /** Connects as an ordinary app role: it can write to the shop but owns nothing. */
  appPool: pg.Pool;
  appUrl: string;
}

/** Creates a made-up shop in a fresh database, with Unwind installed and every table tracked. */
export async function createShop(): Promise<Shop> {
  const db = await createTestDatabase();
  await db.pool.query(SHOP_SCHEMA);
  await install(db.pool);
  for (const table of SHOP_TABLES) {
    await track(db.pool, table);
  }

  // Roles belong to the whole server, so each shop gets a role name of its own.
  const role = `shop_app_${randomUUID().replaceAll('-', '')}`;
  const quotedRole = pg.escapeIdentifier(role);
  await db.pool.query(`create role ${quotedRole} login password 'app'`);
  await db.pool.query(
    `grant select, insert, update, delete on all tables in schema public to ${quotedRole}`,
  );
  const appUrl = new URL(db.url);
  appUrl.username = role;
  appUrl.password = 'app';
  const appPool = new pg.Pool({ connectionString: appUrl.href });

  return {
    ...db,
    appPool,
    appUrl: appUrl.href,
    drop: async () => {
      await appPool.end();
      await db.pool.query(`drop owned by ${quotedRole}`);
      await db.pool.query(`drop role ${quotedRole}`);
      await db.drop();
    },
  };
}
