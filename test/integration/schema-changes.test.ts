import { findSchemaDrift, runMigration, track } from '@unwind/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearLog, readChanges, readEvents, readTargets, readVersion } from '../support/log.js';
import { createShop, type Shop } from '../support/shop.js';

describe('schema changes', () => {
  let shop: Shop;
  let version: number;

  beforeAll(async () => {
    shop = await createShop();
  });

  afterAll(async () => {
    await shop.drop();
  });

  beforeEach(async () => {
    await shop.pool.query(`
      drop table if exists gadget, gizmo;
      create table gadget (id int primary key, size int, colour text);
      insert into gadget values (1, 5, 'red')`);
    await track(shop.pool, 'gadget');
    version = (await readVersion(shop.pool, 'public.gadget')) ?? Infinity;
    await clearLog(shop.pool);
  });

  it('ALTER TABLE on a tracked table bumps the version and records an event', async () => {
    await shop.pool.query('alter table gadget add constraint positive check (size > 0)');
    expect(await readVersion(shop.pool, 'public.gadget')).toBeGreaterThan(version);
    expect(await readEvents(shop.pool)).toMatchObject([
      { kind: 'ddl', table_name: 'public.gadget' },
    ]);
  });

  it('ignores ALTER TABLE on a table that is not tracked', async () => {
    await shop.pool.query('create table other (id int); alter table other add column x int');
    expect(await readEvents(shop.pool)).toEqual([]);
  });

  it('undoes the version bump when the ALTER TABLE rolls back', async () => {
    await shop.pool.query('begin; alter table gadget add column weight int; rollback');
    expect(await readVersion(shop.pool, 'public.gadget')).toBe(version);
    expect(await readEvents(shop.pool)).toEqual([]);
  });

  it('starts watching a new column straight away', async () => {
    await shop.pool.query('alter table gadget add column weight int default 3');
    await shop.pool.query('update gadget set weight = 3');
    expect(await readTargets(shop.pool)).toEqual(['public.gadget.weight']);
    const [change] = await readChanges(shop.pool);
    expect(change).toMatchObject({ changed_cols: [], new_row: { weight: 3 } });
    expect(change?.schema_version).toBeGreaterThan(version);
  });

  it('uses the new name after a column is renamed', async () => {
    await shop.pool.query('alter table gadget rename column size to length');
    await shop.pool.query('update gadget set length = 5');
    expect(await readTargets(shop.pool)).toEqual(['public.gadget.length']);
    expect(await readVersion(shop.pool, 'public.gadget')).toBeGreaterThan(version);
  });

  it('follows a renamed table', async () => {
    await shop.pool.query('alter table gadget rename to gizmo');
    await shop.pool.query('update gizmo set size = 6');
    expect(await readChanges(shop.pool)).toMatchObject([{ table_name: 'public.gizmo' }]);
    expect(await readVersion(shop.pool, 'public.gadget')).toBeUndefined();
    expect(await readVersion(shop.pool, 'public.gizmo')).toBeGreaterThan(version);
  });

  it('records a dropped table and stops tracking it', async () => {
    await shop.pool.query('drop table gadget');
    expect(await readEvents(shop.pool)).toMatchObject([
      { kind: 'ddl', table_name: 'public.gadget', detail: 'DROP TABLE' },
    ]);
    expect(await readVersion(shop.pool, 'public.gadget')).toBeUndefined();
  });

  it('reports no drift, because the event trigger keeps up', async () => {
    await shop.pool.query('alter table gadget add column weight int');
    expect(await findSchemaDrift(shop.pool)).toEqual([]);
  });

  describe('runMigration', () => {
    it('allows changes that PostgreSQL refuses while columns are watched', async () => {
      await expect(shop.pool.query('alter table gadget drop column colour')).rejects.toThrow(
        'other objects depend on it',
      );
      await runMigration(shop.pool, ['gadget'], async (tx) => {
        await tx.query('alter table gadget alter column size type bigint');
        await tx.query('alter table gadget drop column colour');
        await tx.query('update gadget set size = 8');
      });
      expect(await readChanges(shop.pool)).toMatchObject([{ new_row: { id: 1, size: 8 } }]);
      expect(await readVersion(shop.pool, 'public.gadget')).toBeGreaterThan(version);

      await clearLog(shop.pool);
      await shop.pool.query('update gadget set size = 8');
      expect(await readTargets(shop.pool)).toEqual(['public.gadget.size']);
    });

    it('puts everything back when the migration fails', async () => {
      await expect(
        runMigration(shop.pool, ['gadget'], (tx) =>
          tx.query('alter table gadget drop column nope'),
        ),
      ).rejects.toThrow('does not exist');
      await shop.pool.query('update gadget set size = 5');
      expect(await readTargets(shop.pool)).toEqual(['public.gadget.size']);
      expect(await readVersion(shop.pool, 'public.gadget')).toBe(version);
    });

    it('copes with a migration that drops the table', async () => {
      await runMigration(shop.pool, ['gadget'], (tx) => tx.query('drop table gadget'));
      expect(await readVersion(shop.pool, 'public.gadget')).toBeUndefined();
    });

    it('shows an unfinished migration when the two halves run separately', async () => {
      await shop.pool.query("select unwind.begin_migration('gadget')");
      await shop.pool.query('alter table gadget drop column colour');
      expect(await findSchemaDrift(shop.pool)).toEqual([
        { table: 'public.gadget', problem: 'a migration was started and not finished' },
      ]);
      await shop.pool.query("select unwind.end_migration('gadget')");
      expect(await findSchemaDrift(shop.pool)).toEqual([]);
    });
  });
});
