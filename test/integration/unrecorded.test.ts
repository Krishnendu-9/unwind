import { readFile } from 'node:fs/promises';
import {
  addRule,
  apply,
  approveRule,
  describePlan,
  getAction,
  listRules,
  plan,
  rejectRule,
  renderAction,
  renderPlan,
  runMigration,
  scrub,
  track,
  untrack,
} from '@unwind/core';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act as runSql, outline } from '../support/actions.js';
import type { TestDatabase } from '../support/database.js';
import { connectAs, createDemoShop } from '../support/demo.js';
import { readChanges } from '../support/log.js';

/** Values that aren't in the log: hidden by a rule, or impossible to store as jsonb. */

let shop: TestDatabase;
let pool: pg.Pool;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  await pool.query(`
    create table users (
      id int primary key, email text unique, password_hash text not null, phone text);
    create table documents (id int primary key, title text, body json)`);
  await track(pool, 'users');
  await track(pool, 'documents');
});

afterEach(async () => {
  await shop.drop();
});

const act = (sql: string): Promise<number> => runSql(pool, 'rahul', 'Mistake', sql);

const undo = async (id: number, answers: Record<string, 'keep' | 'restore'> = {}) =>
  apply(pool, id, await plan(pool, id), { answers });

async function column<T>(sql: string): Promise<T[]> {
  const { rows } = await pool.query<[T]>({ text: sql, rowMode: 'array' });
  return rows.map(([value]) => value);
}

/** Everything in Unwind's own tables, as text. */
async function wholeLog(): Promise<string> {
  const texts = await Promise.all(
    ['action', 'change', 'undo_run'].map((name) =>
      column<string | null>(`select string_agg(t::text, ' ') from unwind.${name} t`),
    ),
  );
  return texts.flat().join(' ');
}

describe('json that jsonb cannot hold', () => {
  const ODD = String.raw`{"a": "\u0000"}`;
  const add = (id: number, body: string): Promise<unknown> =>
    pool.query('insert into documents values ($1, $2, $3)', [id, 'Old', body]);

  it('does not stop the app from saving it, and the log says what it lacks', async () => {
    await add(1, ODD);
    await pool.query("update documents set title = 'New'");
    await pool.query('delete from documents');
    const { rows } = await pool.query(
      'select op, old_row, new_row, changed_cols, unrecorded from unwind.change order by id',
    );
    expect(rows).toEqual([
      {
        op: 'I',
        old_row: null,
        new_row: { id: 1, title: 'Old' },
        changed_cols: null,
        unrecorded: ['body'],
      },
      {
        op: 'U',
        old_row: { id: 1, title: 'Old' },
        new_row: { id: 1, title: 'New' },
        changed_cols: ['title'],
        unrecorded: ['body'],
      },
      {
        op: 'D',
        old_row: { id: 1, title: 'New' },
        new_row: null,
        changed_cols: null,
        unrecorded: ['body'],
      },
    ]);
  });

  it('is left alone by an undo of another column', async () => {
    await add(1, ODD);
    const id = await act("update documents set title = 'Wrong'");
    expect(outline(await plan(pool, id))).toEqual(['restore_value documents {"id": 1} title']);
    expect((await undo(id)).status).toBe('applied');
    expect(await column('select title from documents')).toEqual(['Old']);
    expect(await column('select body::text from documents')).toEqual([ODD]);
  });

  it.each([
    ['became', '{"a": 1}', ODD],
    ['was', ODD, '{"a": 1}'],
    ['stayed', ODD, String.raw`{"b": "\u0000"}`],
  ])('is asked about if the value %s such json', async (_when, before, after) => {
    await add(1, before);
    const id = await runSql(pool, 'rahul', 'Mistake', `update documents set body = '${after}'`);
    const preview = await plan(pool, id);
    expect(outline(preview)).toEqual(['ask not_recorded documents {"id": 1} body']);
    expect(preview.groups[0]?.options.map(({ value }) => value)).toEqual(['keep']);
    expect((await undo(id)).status).toBe('unchanged');
  });

  it('can be written by someone later without breaking the preview', async () => {
    await add(1, '{"a": 1}');
    const id = await act(`update documents set body = '{"a": 2}'`);
    await pool.query('update documents set body = $1', [ODD]);
    const preview = await plan(pool, id);
    expect(outline(preview)).toEqual(['ask changed_later documents {"id": 1} body']);
    expect((await undo(id, { q1: 'restore' })).status).toBe('applied');
    expect(await column('select body::text from documents')).toEqual(['{"a": 1}']);
  });

  it('can also be inside an array or a composite value', async () => {
    await pool.query(`
      create type note as (body json);
      create table notes (id int primary key, list json[], one note, "a ""b""" json, n numeric)`);
    await track(pool, 'notes');
    await pool.query(
      'insert into notes values (1, array[$1::json], row($1::json)::note, $1::json, 1.50)',
      [ODD],
    );
    const id = await act('update notes set n = 2');
    const [insert] = await readChanges(pool);
    expect(insert?.new_row).toEqual({ id: 1, n: 1.5 });
    expect(await column('select unrecorded from unwind.change where op = $$I$$')).toEqual([
      ['a "b"', 'list', 'one'],
    ]);
    expect((await undo(id)).status).toBe('applied');
    expect(await column('select n::text from notes')).toEqual(['1.50']);
  });

  it('does not get in the way of finding rows that refer to each other', async () => {
    await pool.query(
      `create table pages (id int primary key, document_id int references documents, extra json)`,
    );
    await track(pool, 'pages');
    const id = await act("insert into documents values (7, 'New', null)");
    await pool.query('insert into pages values (1, 7, $1)', [ODD]);
    expect(outline(await plan(pool, id))).toEqual(['ask still_referenced documents {"id": 7}']);
  });
});

describe('a redact rule', () => {
  const SECRET = 'very-secret-hash';

  beforeEach(async () => {
    await addRule(pool, { kind: 'redact', table: 'users', column: 'password_hash' });
    await pool.query(`insert into users values (1, 'asha@example.test', '${SECRET}', '123')`);
  });

  it('keeps the value out of the log, but not the fact that it changed', async () => {
    const id = await act(`update users set password_hash = '${SECRET}-2'`);
    const [, update] = await readChanges(pool);
    expect(update).toMatchObject({ changed_cols: ['password_hash'] });
    await pool.query('delete from users');
    expect(await wholeLog()).not.toContain(SECRET);

    const text = renderAction(await getAction(pool, id));
    expect(text).toContain('password hash changed (not in the log)');
    expect(JSON.stringify(await getAction(pool, id))).not.toContain(SECRET);
  });

  it('makes the preview say what it cannot put back, and undoes the rest', async () => {
    const id = await act(`update users set password_hash = 'x', phone = '999'`);
    const preview = await plan(pool, id);
    expect(outline(preview)).toEqual([
      'restore_value users {"id": 1} phone',
      'ask not_recorded users {"id": 1} password_hash',
    ]);
    expect(renderPlan(preview)).toContain('its old value is not in the log');
    expect((await undo(id)).status).toBe('applied');
    expect(await column('select phone from users')).toEqual(['123']);
    expect(await column('select password_hash from users')).toEqual(['x']);
  });

  it('does not offer to put a row back if the missing value is required', async () => {
    const id = await act('delete from users');
    const preview = await plan(pool, id);
    expect(outline(preview)).toEqual(['ask not_recorded users {"id": 1}']);
    expect(preview.groups[0]?.options.map(({ value }) => value)).toEqual(['keep']);
    expect(preview.warnings.map(({ message }) => message).join()).toContain('users.password_hash');
  });

  it('puts a row back without the value if a person agrees, and the table allows it', async () => {
    await pool.query('alter table users alter password_hash drop not null');
    const id = await act('delete from users');
    expect((await undo(id)).status).toBe('unchanged');
    expect((await undo(id, { q1: 'restore' })).status).toBe('applied');
    const { rows } = await pool.query('select * from users');
    expect(rows).toEqual([
      { id: 1, email: 'asha@example.test', password_hash: null, phone: '123' },
    ]);
  });

  it('warns before an undo removes a row whose value could not come back', async () => {
    const id = await act(`insert into users values (2, 'ben@example.test', 'x')`);
    const preview = await plan(pool, id);
    expect(outline(preview)).toEqual(['delete_row users {"id": 2}']);
    expect(preview.warnings.map(({ kind }) => kind)).toContain('not_recorded');
  });

  it.each([
    ['a renamed column', 'alter table users rename password_hash to secret', 'users', 'secret'],
    ['a renamed table', 'alter table users rename to people', 'people', 'password_hash'],
  ])('follows %s', async (_what, sql, table, name) => {
    await pool.query(sql);
    await pool.query(`update ${table} set ${name} = '${SECRET}-2'`);
    expect(await wholeLog()).not.toContain(SECRET);
    expect(await listRules(pool)).toContainEqual(
      expect.objectContaining({ kind: 'redact', table: `public.${table}`, column: name }),
    );
  });

  it('holds after a rename even where the server allows no event trigger', async () => {
    await pool.query('drop event trigger unwind_on_alter');
    await pool.query('alter table users rename password_hash to secret');
    await pool.query(`update users set secret = '${SECRET}-2'`);
    await track(pool, 'users');
    await pool.query(`update users set secret = '${SECRET}-3'`);
    expect(await wholeLog()).not.toContain(SECRET);
  });

  it("follows columns that take over each other's names, all at once", async () => {
    await addRule(pool, { kind: 'redact', table: 'users', column: 'email' });
    await pool.query(`
      drop event trigger unwind_on_alter;
      alter table users rename phone to old_phone;
      alter table users rename email to phone;
      alter table users rename password_hash to email`);
    await track(pool, 'users');
    await pool.query("update users set phone = 'hidden-1', email = 'hidden-2', old_phone = 'seen'");
    const log = await wholeLog();
    expect(log).not.toContain('hidden');
    expect(log).toContain('seen');
    const rules = (await listRules(pool)).filter(({ kind }) => kind === 'redact');
    expect(rules.map(({ column: name }) => name).sort()).toEqual(['email', 'phone']);
  });

  it('is not stopped by a rule that an earlier column left behind', async () => {
    await pool.query('alter table users add column secret text');
    await addRule(pool, { kind: 'redact', table: 'users', column: 'secret' });
    await runMigration(pool, ['users'], async (tx) => {
      await tx.query('alter table users drop column secret');
    });
    await pool.query('alter table users rename password_hash to secret');
    await pool.query("update users set secret = 'hidden-1'");
    expect(await wholeLog()).not.toContain('hidden');
    expect((await listRules(pool)).filter(({ kind }) => kind === 'redact')).toHaveLength(1);
  });

  it('holds after the table is untracked and tracked again, or created again', async () => {
    await untrack(pool, 'users');
    await track(pool, 'users');
    await pool.query(`update users set password_hash = '${SECRET}-2'`);
    await pool.query('drop table users');
    await pool.query('create table users (phone text, password_hash text, id int primary key)');
    await track(pool, 'users');
    await pool.query(`insert into users values ('1', '${SECRET}', 1)`);
    expect(await wholeLog()).not.toContain(SECRET);
  });

  it('only starts when it is approved, and ends when it is rejected', async () => {
    const [rule] = (await listRules(pool)).filter(({ kind }) => kind === 'redact');
    await rejectRule(pool, rule?.id ?? 0);
    await pool.query("update users set password_hash = 'visible-1'");
    expect(await wholeLog()).toContain('visible-1');
    await approveRule(pool, rule?.id ?? 0);
    await pool.query("update users set password_hash = 'hidden-2'");
    expect(await wholeLog()).not.toContain('hidden-2');
  });

  it('can only be added, approved or rejected by whoever decides what is recorded', async () => {
    await pool.query(await readFile('demo/roles.sql', 'utf8'));
    const operator = connectAs(shop, 'unwind_web');
    try {
      const refused = 'Only a member of unwind_owner';
      await expect(
        addRule(operator, { kind: 'redact', table: 'products', column: 'name' }),
      ).rejects.toThrow(refused);
      const [rule] = (await listRules(pool)).filter(({ kind }) => kind === 'redact');
      await expect(rejectRule(operator, rule?.id ?? 0)).rejects.toThrow(refused);
      // Other rules are still the operator's work.
      await addRule(operator, { kind: 'ignore', table: 'products', column: 'description' });
    } finally {
      await operator.end();
    }
  });

  it.each([
    ['a primary key', 'users', 'id'],
    ['a link to another table', 'orders', 'customer_id'],
    ['a counter', 'products', 'stock'],
    ['a copy', 'orders', 'unit_price'],
    ['the source of a copy', 'products', 'price'],
  ])('is refused for %s, which an undo needs', async (_what, table, name) => {
    await expect(addRule(pool, { kind: 'redact', table, column: name })).rejects.toThrow(
      'an undo needs',
    );
  });

  it('is respected by later rules', async () => {
    await expect(
      addRule(pool, {
        kind: 'copy',
        table: 'documents',
        column: 'title',
        sourceTable: 'users',
        sourceColumn: 'password_hash',
        join: { id: 'id' },
      }),
    ).rejects.toThrow('kept out of the log');
  });

  it('also keeps the value out of the names in a preview', async () => {
    await addRule(pool, { kind: 'redact', table: 'users', column: 'email' });
    const id = await act("update users set phone = '999'");
    const view = await describePlan(pool, await plan(pool, id));
    expect(view.changes[0]?.rows[0]).toMatchObject({ key: 'id 1', name: null });
  });
});

describe('scrub', () => {
  const SECRET = 'very-secret-hash';

  it('takes a value out of what was logged before the rule, and out of stored undo plans', async () => {
    await pool.query(`insert into users values (1, 'asha@example.test', 'x', '123')`);
    const wrong = await act(`update users set password_hash = '${SECRET}', phone = '999'`);
    expect((await undo(wrong)).status).toBe('applied');
    const gone = await act('delete from users');
    expect((await undo(gone)).status).toBe('applied');
    expect(await wholeLog()).toContain(SECRET);

    await expect(scrub(pool, 'users', 'password_hash')).rejects.toThrow('redact');
    await addRule(pool, { kind: 'redact', table: 'users', column: 'password_hash' });
    const counts = await scrub(pool, 'users', 'password_hash', { dryRun: true });
    expect(await wholeLog()).toContain(SECRET);
    expect(await scrub(pool, 'users', 'password_hash')).toEqual(counts);
    expect(counts).toEqual({ changes: 5, undoPlans: 2 });
    expect(await wholeLog()).not.toContain(SECRET);
    expect(await scrub(pool, 'users', 'password_hash')).toEqual({ changes: 0, undoPlans: 0 });
    // The rest is still there.
    expect(await wholeLog()).toContain('999');
    expect(await column('select phone from users')).toEqual(['123']);
  });

  it('also works for the name that a column had before', async () => {
    await pool.query(`insert into users values (1, 'asha@example.test', '${SECRET}', '123')`);
    await pool.query('alter table users rename to people');
    await expect(scrub(pool, 'people', 'password_hash')).rejects.toThrow('needs a redact rule');
    expect(await scrub(pool, 'public.users', 'password_hash')).toEqual({
      changes: 1,
      undoPlans: 0,
    });
    expect(await wholeLog()).not.toContain(SECRET);
  });

  it('refuses a name that is nowhere, a key, and an operator', async () => {
    await pool.query(`insert into users values (1, 'asha@example.test', 'x', '123')`);
    await expect(scrub(pool, 'public.users', 'pasword_hash')).rejects.toThrow('There is no column');
    await pool.query('alter table users rename to people');
    await expect(scrub(pool, 'public.users', 'id')).rejects.toThrow('part of the key');
    await pool.query(await readFile('demo/roles.sql', 'utf8'));
    const operator = connectAs(shop, 'unwind_web');
    try {
      await expect(scrub(operator, 'public.users', 'phone')).rejects.toThrow('permission denied');
    } finally {
      await operator.end();
    }
  });

  it('leaves actions that can still be undone', async () => {
    await pool.query(`insert into users values (1, 'asha@example.test', 'x', '123')`);
    const id = await act(`update users set password_hash = '${SECRET}', phone = '999'`);
    await addRule(pool, { kind: 'redact', table: 'users', column: 'password_hash' });
    await scrub(pool, 'users', 'password_hash');
    expect(outline(await plan(pool, id))).toEqual([
      'restore_value users {"id": 1} phone',
      'ask not_recorded users {"id": 1} password_hash',
    ]);
  });
});
