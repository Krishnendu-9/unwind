import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/database.js';

/**
 * Checks PostgreSQL itself, not Unwind. Capture relies on `AFTER UPDATE OF <column>` statement
 * triggers, so these tests pin down exactly when they fire.
 */
describe('AFTER UPDATE OF <column> FOR EACH STATEMENT on PostgreSQL 16', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
    await db.pool.query(`
      create table fired (id int generated always as identity, name text);
      create function note() returns trigger language plpgsql as
        $$ begin insert into fired (name) values (tg_argv[0]); return null; end $$;

      create table item (id int primary key, price int, note text, touched int default 0);
      create function touch() returns trigger language plpgsql as
        $$ begin new.touched := old.touched + 1; return new; end $$;
      create trigger touch before update on item for each row execute function touch();
      create trigger t1 after update of price on item for each statement execute function note('price');
      create trigger t2 after update of note on item for each statement execute function note('note');
      create trigger t3 after update of touched on item for each statement execute function note('touched');
      create trigger t4 after update on item for each row execute function note('row');

      create table child (
        id int primary key,
        item_id int references item (id) on delete set null on update cascade
      );
      create trigger c1 after update of item_id on child
        for each statement execute function note('child.item_id');

      create table part (id int, price int, primary key (id)) partition by range (id);
      create table part_1 partition of part for values from (0) to (100);
      create trigger p1 after update of price on part for each statement execute function note('part.price');
      create trigger p2 after update on part for each row execute function note('part.row');
    `);
  });

  afterAll(async () => {
    await db.drop();
  });

  beforeEach(async () => {
    await db.pool.query(`
      truncate child, item, part;
      insert into item values (1, 10, 'a'), (2, 20, 'b');
      insert into child values (1, 1);
      insert into part values (1, 10);
      truncate fired;
    `);
  });

  async function firedBy(sql: string): Promise<string[]> {
    await db.pool.query(sql);
    const { rows } = await db.pool.query<{ name: string }>('select name from fired order by id');
    return rows.map((row) => row.name);
  }

  it('fires once per statement, after the row triggers', async () => {
    expect(await firedBy('update item set price = price + 1')).toEqual(['row', 'row', 'price']);
  });

  it('fires when the same value is saved', async () => {
    expect(await firedBy('update item set price = 10 where id = 1')).toEqual(['row', 'price']);
  });

  it('fires for every column in the SET list and no others', async () => {
    expect(await firedBy("update item set price = 1, note = 'x' where id = 1")).toEqual([
      'row',
      'price',
      'note',
    ]);
  });

  it('does not fire for a column that only a BEFORE trigger changed', async () => {
    expect(await firedBy('update item set price = 1 where id = 1')).not.toContain('touched');
  });

  it('fires even when no row matched', async () => {
    expect(await firedBy('update item set price = 1 where id = 99')).toEqual(['price']);
  });

  it('fires for ON CONFLICT DO UPDATE when a row conflicted', async () => {
    const sql =
      'insert into item values (1, 5) on conflict (id) do update set price = excluded.price';
    expect(await firedBy(sql)).toEqual(['row', 'price']);
  });

  it('fires for ON CONFLICT DO UPDATE even when nothing conflicted', async () => {
    const sql =
      'insert into item values (3, 5) on conflict (id) do update set price = excluded.price';
    expect(await firedBy(sql)).toEqual(['price']);
  });

  it('does not fire for ON CONFLICT DO NOTHING', async () => {
    expect(await firedBy('insert into item values (1, 5) on conflict do nothing')).toEqual([]);
  });

  it('fires for MERGE', async () => {
    const sql = `merge into item using (values (1, 7)) v (id, price) on item.id = v.id
                 when matched then update set price = v.price`;
    expect(await firedBy(sql)).toEqual(['row', 'price']);
  });

  it('fires for foreign key actions', async () => {
    expect(await firedBy('delete from item where id = 1')).toEqual(['child.item_id']);
  });

  it('is skipped when a partition is updated directly, although row triggers are not', async () => {
    expect(await firedBy('update part set price = 1')).toEqual(['part.row', 'part.price']);
    await db.pool.query('truncate fired');
    expect(await firedBy('update part_1 set price = 2')).toEqual(['part.row']);
  });
});
