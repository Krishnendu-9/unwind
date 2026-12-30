import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { postgresImage } from '../support/postgres.js';
import {
  addRule,
  apply,
  describeTables,
  getAction,
  install,
  plan,
  renderPlan,
  saveSuggestions,
  track,
} from '@unwind/core';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { act as runSql } from '../support/actions.js';

/**
 * What tables can do since PostgreSQL 17 and 18. This starts a server of its own, so that it always
 * runs, whatever version the other tests use.
 */
let container: StartedPostgreSqlContainer;
let admin: pg.Client;
let pool: pg.Pool;
let databases = 0;

beforeAll(async () => {
  container = await new PostgreSqlContainer(postgresImage('18'))
    .withCommand(['postgres', '-c', 'fsync=off'])
    .start();
  admin = new pg.Client({ connectionString: container.getConnectionUri() });
  await admin.connect();
});

afterAll(async () => {
  await admin.end();
  await container.stop();
});

beforeEach(async () => {
  databases += 1;
  await admin.query(`create database shop_${databases}`);
  const url = new URL(container.getConnectionUri());
  url.pathname = `/shop_${databases}`;
  pool = new pg.Pool({ connectionString: url.href });
  await install(pool);
});

afterEach(async () => {
  await pool.end();
});

const act = (sql: string): Promise<number> => runSql(pool, 'rahul', 'Action', sql);

async function rows(sql: string): Promise<unknown[]> {
  return (await pool.query({ text: sql, rowMode: 'array' })).rows as unknown[];
}

/** Undoes an action that needs no answers. */
async function undo(id: number): Promise<string> {
  const preview = await plan(pool, id);
  expect(preview.groups).toEqual([]);
  return (await apply(pool, id, preview)).status;
}

describe('virtual generated columns', () => {
  beforeEach(async () => {
    await pool.query(`
      create table item (id int primary key, net int, gross int generated always as (net * 2) virtual,
        stored int generated always as (net * 3) stored);
      create table sale (id int primary key, item_id int references item, paid int)`);
    await track(pool, 'item');
    await track(pool, 'sale');
    await act('insert into item values (1, 10), (2, 20)');
  });

  it('are not in the log, and it says so instead of calling them null', async () => {
    const id = await act('update item set net = 99 where id = 1');
    const [row] = (await getAction(pool, id)).rows;
    expect(row).toMatchObject({ changed: ['net', 'stored'], unrecorded: ['gross'] });
    expect(row?.before).toEqual({ id: '1', net: '10', stored: '30' });
  });

  it('do not get in the way of an undo', async () => {
    const changed = await act('update item set net = 99 where id = 1');
    const deleted = await act('delete from item where id = 2');
    const added = await act('insert into item values (3, 30)');
    expect(renderPlan(await plan(pool, deleted))).not.toContain('gross');
    for (const id of [added, deleted, changed]) {
      expect(await undo(id)).toBe('applied');
    }
    expect(await rows('select * from item order by id')).toEqual([
      [1, 10, 20, 30],
      [2, 20, 40, 60],
    ]);
  });

  it('are noticed when they are added later', async () => {
    await pool.query('alter table sale add column double int generated always as (paid * 2)');
    const id = await act('insert into sale values (1, 1, 5)');
    expect((await getAction(pool, id)).rows[0]?.unrecorded).toEqual(['double']);
  });

  it('cannot be part of a rule that needs their values', async () => {
    const copy = { kind: 'copy', table: 'sale', column: 'paid', sourceTable: 'item' } as const;
    await expect(addRule(pool, { ...copy, sourceColumn: 'gross' })).rejects.toThrow(
      'public.item.gross is a virtual generated column',
    );
    await expect(
      addRule(pool, { kind: 'counter', table: 'item', column: 'gross' }),
    ).rejects.toThrow('virtual');
    await addRule(pool, { ...copy, sourceColumn: 'stored' });

    // An order that copied a stored one is found, as before.
    const id = await act('update item set net = 99 where id = 1');
    await act('insert into sale select 1, id, stored from item where id = 1');
    expect((await plan(pool, id)).groups).toHaveLength(1);
  });

  it('are left out of suggestions, with the reason', async () => {
    const tables = await describeTables(pool);
    const link = { table: 'sale', column: 'paid', sourceTable: 'item', reason: 'It fits' };
    const result = await saveSuggestions(
      pool,
      tables,
      { copies: [{ ...link, sourceColumn: 'gross', through: 'item_id' }], counters: [] },
      { by: 'model' },
    );
    expect(result.added).toEqual([]);
    expect(result.unusable[0]?.problem).toContain('virtual');
  });
});

describe('keys with a period', () => {
  beforeEach(async () => {
    await pool.query(`
      create extension btree_gist;
      create table booking (room int, during daterange, who text,
        primary key (room, during without overlaps));
      create table guest (id int primary key, room int, during daterange, booked_by text,
        constraint guest_has_booking foreign key (room, period during)
          references booking (room, period during))`);
    await track(pool, 'booking');
    await track(pool, 'guest');
    await act("insert into booking values (1, '[2026-01-01,2026-02-01)', 'asha')");
  });

  const STAY = "insert into guest values (1, 1, '[2026-01-05,2026-01-07)', 'asha')";

  it('let a row come back whose period lies within that of its parent', async () => {
    await act(STAY);
    const id = await act('delete from guest');
    expect(renderPlan(await plan(pool, id))).toContain(
      "can't check these constraints in advance: guest_has_booking",
    );
    expect(await undo(id)).toBe('applied');
    expect(await rows('select id from guest')).toEqual([[1]]);
  });

  it('are named before a row is removed that others may need, and stop the undo', async () => {
    const id = await act("insert into booking values (2, '[2026-01-01,2026-02-01)', 'ben')");
    await act("insert into guest values (2, 2, '[2026-01-05,2026-01-07)', 'ben')");
    expect(renderPlan(await plan(pool, id))).toContain('guest_has_booking');
    expect(await undo(id)).toBe('failed');
    expect(await rows('select count(*)::int from booking')).toEqual([[2]]);
  });

  it('cannot join a copy rule, because the row that was copied from would not be found', async () => {
    await expect(
      addRule(pool, {
        kind: 'copy',
        table: 'guest',
        column: 'booked_by',
        sourceTable: 'booking',
        sourceColumn: 'who',
      }),
    ).rejects.toThrow('guest_has_booking');
  });
});

it('puts a row back without its parent if the key is not enforced', async () => {
  await pool.query(`
    create table team (id int primary key);
    create table person (id int primary key, team_id int references team not enforced)`);
  await track(pool, 'team');
  await track(pool, 'person');
  await act('insert into person values (1, 7)');
  const id = await act('delete from person');
  expect(await undo(id)).toBe('applied');
  expect(await rows('table person')).toEqual([[1, 7]]);
});

it('undoes a MERGE that also deletes what is missing in its source', async () => {
  await pool.query('create table item (id int primary key, stock int)');
  await track(pool, 'item');
  await act('insert into item values (1, 10), (2, 20)');
  const id = await act(`
    merge into item using (values (1, 11), (3, 30)) s (id, stock) on item.id = s.id
    when matched then update set stock = s.stock
    when not matched then insert values (s.id, s.stock)
    when not matched by source then delete`);
  expect(await undo(id)).toBe('applied');
  expect(await rows('select * from item order by id')).toEqual([
    [1, 10],
    [2, 20],
  ]);
});
