import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import {
  describeTables,
  findSchemaDrift,
  install,
  runMigration,
  saveSuggestions,
  track,
} from '@unwind/core';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readChanges, readTargets, readVersion } from '../support/log.js';
import { POSTGRES_IMAGE } from '../support/postgres.js';

/**
 * Hosted PostgreSQL often gives you a role that can create roles but isn't a superuser. This needs
 * a server of its own, because on the shared one a superuser has already created Unwind's roles.
 */
describe('installing without a superuser', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;

  beforeAll(async () => {
    container = await new PostgreSqlContainer(POSTGRES_IMAGE).start();
    const admin = new pg.Client({ connectionString: container.getConnectionUri() });
    await admin.connect();
    await admin.query("create role dev login createrole password 'dev'");
    await admin.query('create database shop owner dev');
    await admin.end();
    const url = new URL(container.getConnectionUri());
    url.username = 'dev';
    url.password = 'dev';
    url.pathname = '/shop';
    pool = new pg.Pool({ connectionString: url.href });
  }, 120_000);

  afterAll(async () => {
    await pool.end();
    await container.stop();
  });

  it('installs, and says it will compare layouts instead', async () => {
    const result = await install(pool);
    expect(result.schemaChangeDetection).toBe('layout-comparison');
    expect((await install(pool)).applied).toEqual([]);
  });

  it('captures writes', async () => {
    await pool.query('create table item (id int primary key, price int)');
    await track(pool, 'item');
    await pool.query('insert into item values (1, 10); update item set price = 10');
    expect((await readChanges(pool)).map((change) => change.op)).toEqual(['I', 'U']);
    expect(await readTargets(pool)).toEqual(['public.item.price']);
    expect(await findSchemaDrift(pool)).toEqual([]);
  });

  it('notices a changed table, and tracking it again catches up', async () => {
    const before = await readVersion(pool, 'public.item');
    await pool.query('alter table item add column note text');
    expect(await findSchemaDrift(pool)).toEqual([
      { table: 'public.item', problem: 'its columns changed' },
    ]);
    await track(pool, 'item');
    expect(await findSchemaDrift(pool)).toEqual([]);
    expect(await readVersion(pool, 'public.item')).toBeGreaterThan(before ?? Infinity);
  });

  it('supports runMigration', async () => {
    await runMigration(pool, ['item'], (tx) => tx.query('alter table item drop column note'));
    expect(await findSchemaDrift(pool)).toEqual([]);
  });

  it('can store suggestions', async () => {
    const tables = await describeTables(pool);
    const counters = [{ table: 'item', column: 'price', reason: 'For this test' }];
    const { added } = await saveSuggestions(pool, tables, { copies: [], counters }, { by: 'test' });
    expect(added).toMatchObject([{ column: 'price', status: 'suggested', origin: 'ai' }]);
  });

  it('notices renamed and dropped tables', async () => {
    await pool.query('alter table item rename to thing');
    expect(await findSchemaDrift(pool)).toEqual([
      { table: 'public.item', problem: 'it was renamed to public.thing' },
    ]);
    await pool.query('drop table thing');
    expect(await findSchemaDrift(pool)).toEqual([
      { table: 'public.item', problem: 'it was dropped' },
    ]);
  });
});
