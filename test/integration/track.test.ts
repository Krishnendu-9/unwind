import { install, track, untrack } from '@unwind/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearLog, readChanges, readEvents, readVersion } from '../support/log.js';
import { createShop, type Shop } from '../support/shop.js';

describe('install, track and untrack', () => {
  let shop: Shop;

  beforeAll(async () => {
    shop = await createShop();
  });

  afterAll(async () => {
    await shop.drop();
  });

  beforeEach(async () => {
    await clearLog(shop.pool);
  });

  it('can be installed again without changing anything', async () => {
    expect(await install(shop.pool)).toEqual({
      applied: [],
      schemaChangeDetection: 'event-trigger',
    });
  });

  it('can track a table twice without a new schema version', async () => {
    const before = await readVersion(shop.pool, 'public.products');
    await track(shop.pool, 'products');
    expect(before).toBeGreaterThan(0);
    expect(await readVersion(shop.pool, 'public.products')).toBe(before);
  });

  it('repairs missing or disabled triggers, and treats the gap as a new version', async () => {
    const before = await readVersion(shop.pool, 'public.reviews');
    const { rows } = await shop.pool.query<{ name: string }>(
      `select quote_ident(tgname) as name from pg_trigger
       where tgrelid = 'reviews'::regclass and not tgisinternal order by tgname`,
    );
    await shop.pool.query(`drop trigger ${rows[0]?.name ?? ''} on reviews`);
    await track(shop.pool, 'reviews');
    await shop.pool.query("insert into reviews values (70, null, 'Back again')");
    const [change] = await readChanges(shop.pool);
    expect(change).toMatchObject({ op: 'I', pk: { id: 70 } });
    expect(change?.schema_version).toBeGreaterThan(before ?? Infinity);
  });

  it('refuses a write it cannot record, instead of losing it silently', async () => {
    await shop.pool.query('create table orphan (id int primary key)');
    await track(shop.pool, 'orphan');
    await shop.pool.query("delete from unwind.tracked_table where table_name = 'public.orphan'");
    await expect(shop.pool.query('insert into orphan values (1)')).rejects.toThrow(
      'cannot record this change',
    );
    await track(shop.pool, 'orphan');
    await expect(shop.pool.query('insert into orphan values (1)')).resolves.toBeDefined();
  });

  it('refuses a table without a primary key', async () => {
    await shop.pool.query('create table no_key (id int)');
    await expect(track(shop.pool, 'no_key')).rejects.toThrow('has no primary key');
  });

  it.each([
    ['a partitioned table', 'create table p (id int primary key) partition by range (id)', 'p'],
    ['a view', 'create view v as select 1 as id', 'v'],
    [
      'a table with child tables',
      'create table parent (id int primary key); create table kid () inherits (parent)',
      'parent',
    ],
  ])('refuses %s', async (_what, sql, name) => {
    await shop.pool.query(sql);
    await expect(track(shop.pool, name)).rejects.toThrow('cannot be tracked');
  });

  it("refuses Unwind's own tables", async () => {
    await expect(track(shop.pool, 'unwind.rule')).rejects.toThrow('cannot be tracked');
  });

  it('treats a table name as a name, never as SQL', async () => {
    await expect(track(shop.pool, 'products; drop table orders')).rejects.toThrow();
    await expect(shop.pool.query('select 1 from orders')).resolves.toBeDefined();
  });

  it('stops capturing after untrack, and starts a new version when tracked again', async () => {
    await shop.pool.query('create table temp_note (id int primary key)');
    await track(shop.pool, 'temp_note');
    const before = await readVersion(shop.pool, 'public.temp_note');
    await untrack(shop.pool, 'temp_note');
    await shop.pool.query('insert into temp_note values (1)');
    expect(await readChanges(shop.pool)).toEqual([]);
    expect(await readVersion(shop.pool, 'public.temp_note')).toBeUndefined();
    await track(shop.pool, 'temp_note');
    expect(await readVersion(shop.pool, 'public.temp_note')).toBeGreaterThan(before ?? Infinity);
  });

  it('says so when untracking a table that is not tracked', async () => {
    await shop.pool.query('create table never_tracked (id int primary key)');
    await expect(untrack(shop.pool, 'never_tracked')).rejects.toThrow('is not tracked');
  });

  it('blocks TRUNCATE with a clear error, also when it cascades from another table', async () => {
    await shop.pool.query("insert into reviews values (90, null, 'Still here')");
    await expect(shop.pool.query('truncate reviews')).rejects.toThrow(
      'TRUNCATE on public.reviews is blocked because Unwind tracks it',
    );
    await shop.pool.query(`
      create table untracked_parent (id int primary key);
      create table tracked_child (id int primary key, parent_id int references untracked_parent);
      select unwind.track('tracked_child')`);
    await expect(shop.pool.query('truncate untracked_parent cascade')).rejects.toThrow(
      'is blocked',
    );
    const { rows } = await shop.pool.query('select body from reviews where id = 90');
    expect(rows).toEqual([{ body: 'Still here' }]);
  });

  it('can allow TRUNCATE for one table, and then records it', async () => {
    await shop.pool.query('create table cache_entry (id int primary key)');
    await track(shop.pool, 'cache_entry', { allowTruncate: true });
    await shop.pool.query('truncate cache_entry');
    expect(await readEvents(shop.pool)).toMatchObject([
      { kind: 'truncate', table_name: 'public.cache_entry' },
    ]);
  });
});
