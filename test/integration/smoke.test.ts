import { readServerVersion } from '@unwind/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { POSTGRES_VERSION } from '../support/postgres.js';

describe('real PostgreSQL smoke test', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(async () => {
    await db.drop();
  });

  it('runs against the PostgreSQL version that was asked for', async () => {
    const versionNum = await readServerVersion(db.pool);
    expect(String(Math.floor(versionNum / 10000))).toBe(POSTGRES_VERSION);
  });

  it('commits and rolls back for real', async () => {
    await db.pool.query('create table item (id int primary key, name text not null)');
    const client = await db.pool.connect();
    try {
      await client.query('begin');
      await client.query('insert into item values ($1, $2)', [1, 'kept']);
      await client.query('commit');
      await client.query('begin');
      await client.query('insert into item values ($1, $2)', [2, 'rolled back']);
      await client.query('rollback');
    } finally {
      client.release();
    }
    const { rows } = await db.pool.query('select id, name from item order by id');
    expect(rows).toEqual([{ id: 1, name: 'kept' }]);
  });

  it('gives one transaction one id, and the next transaction another', async () => {
    const client = await db.pool.connect();
    const currentId = async (): Promise<string> => {
      const { rows } = await client.query<{ id: string }>(
        'select pg_current_xact_id()::text as id',
      );
      return rows[0]?.id ?? 'missing';
    };
    try {
      await client.query('begin');
      const first = await currentId();
      const second = await currentId();
      await client.query('commit');
      const later = await currentId();
      expect(first).toMatch(/^\d+$/);
      expect(second).toBe(first);
      expect(later).not.toBe(first);
    } finally {
      client.release();
    }
  });

  it('gives each test database its own empty schema', async () => {
    const other = await createTestDatabase();
    try {
      const { rows } = await other.pool.query(
        "select count(*)::int as tables from information_schema.tables where table_schema = 'public'",
      );
      expect(rows).toEqual([{ tables: 0 }]);
    } finally {
      await other.drop();
    }
  });
});
