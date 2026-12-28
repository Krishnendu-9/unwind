import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';

export interface TestDatabase {
  pool: pg.Pool;
  url: string;
  drop: () => Promise<void>;
}

async function runAsAdmin(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: inject('adminUrl') });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** Creates an empty database on the shared container. Call drop() when finished. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const name = `unwind_test_${randomUUID().replaceAll('-', '')}`;
  const quotedName = pg.escapeIdentifier(name);
  await runAsAdmin(`create database ${quotedName}`);

  const url = new URL(inject('adminUrl'));
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.href });

  return {
    pool,
    url: url.href,
    drop: async () => {
      await pool.end();
      await runAsAdmin(`drop database ${quotedName}`);
    },
  };
}
