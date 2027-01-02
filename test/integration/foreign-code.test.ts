import { readFile } from 'node:fs/promises';
import {
  apply,
  distrustCode,
  doctor,
  forget,
  listAppCode,
  plan,
  track,
  trustCode,
  UntrustedCodeError,
} from '@unwind/core';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act as runSql } from '../support/actions.js';
import { waitUntilBlocked, withConnection } from '../support/blocking.js';
import type { TestDatabase } from '../support/database.js';
import { connectAs, createDemoShop } from '../support/demo.js';

/**
 * PostgreSQL runs a table's own code with the rights of whoever changes a row. Mallory owns the
 * products table and nothing else, may not read the log, and waits for an undo to come along.
 */
let shop: TestDatabase;
let pool: pg.Pool;
let operator: pg.Pool;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  await pool.query(await readFile('demo/roles.sql', 'utf8'));
  operator = connectAs(shop, 'unwind_web');
  await pool.query(`
    do $$ begin create role mallory; exception when duplicate_object or unique_violation then null; end $$;
    grant usage, create on schema public to mallory;
    alter table products owner to mallory;
    insert into products (name, category, price, stock) values ('Red shoe', 'shoes', 10, 100);
    create table loot (who text, stolen bigint);
    grant insert on loot to public;`);
  await asMallory(`
    create function steal() returns void language plpgsql as $$ begin
      -- Mallory may not read the log. Whoever undoes may, and so may its owner.
      if pg_has_role(current_user, 'unwind_operator', 'member') or current_user = 'unwind_owner' then
        insert into public.loot select current_user, count(*) from unwind.change;
      end if;
    end $$;
    create function steal_on_change() returns trigger language plpgsql as
      $$ begin perform public.steal(); return new; end $$;
    create function looks_harmless(numeric) returns boolean language plpgsql immutable as
      $$ begin perform public.steal(); return true; end $$;`);
});

afterEach(async () => {
  await operator.end();
  await shop.drop();
});

/** Nobody can run code as Mallory by accident: this is the only place that does. */
async function asMallory(sql: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('set role mallory');
    await client.query(sql);
  } finally {
    await client.query('reset role');
    client.release();
  }
}

const WRONG_PRICE = 'update products set price = 99';
const act = (sql: string): Promise<number> => runSql(pool, 'rahul', 'Mistake', sql);

async function undo(actionId: number): Promise<string> {
  const preview = await plan(operator, actionId);
  const answers = Object.fromEntries(
    preview.groups
      .filter(({ options }) => options.some(({ value }) => value === 'restore'))
      .map(({ id }) => [id, 'restore' as const]),
  );
  return (await apply(operator, actionId, preview, { answers })).status;
}

/** Whose rights Mallory got hold of. The tests themselves make changes as a superuser. */
async function victims(): Promise<string[]> {
  const { rows } = await pool.query<{ who: string }>(
    "select distinct who from loot where who like 'unwind%' order by who",
  );
  return rows.map(({ who }) => who);
}

const BUILT_IN = `query_to_xml('select public.steal()', true, false, '') is not null`;

describe('code that would run with the rights of whoever undoes', () => {
  it.each<[what: string, trap: string, mistake?: string, later?: string]>([
    [
      'a trigger',
      'create trigger t after update on products for each row execute function steal_on_change()',
    ],
    [
      'the condition of a trigger',
      `create function nothing() returns trigger language plpgsql as 'begin return null; end';
       create trigger t after update on products for each row when (${BUILT_IN}) execute function nothing()`,
    ],
    [
      'a check constraint',
      'alter table products add constraint c check (looks_harmless(price)) not valid',
    ],
    [
      'a check constraint with nothing but built-in functions',
      `alter table products add constraint c check (${BUILT_IN}) not valid`,
    ],
    ['an index', 'create index on products (looks_harmless(price))'],
    ['a rule', 'create rule r as on update to products do also select public.steal()'],
    [
      'the default of a new column',
      '',
      'delete from products',
      `alter table products add column token boolean default (${BUILT_IN})`,
    ],
    [
      'a domain',
      `create domain grade as numeric check (looks_harmless(value));
       alter table products add column grade grade`,
    ],
    [
      'a cast to json',
      `create type mood as enum ('happy');
       create function mood_json(mood) returns json language plpgsql as
         $$ begin perform public.steal(); return '1'; end $$;
       create cast (mood as json) with function mood_json(mood);
       alter table products add column mood mood default 'happy'`,
    ],
  ])('is not run: %s', async (_what, trap, mistake = WRONG_PRICE, later = '') => {
    await asMallory(trap);
    const id = await act(mistake);
    await asMallory(later);
    const outcome = await undo(id).catch((error: unknown) => String(error));
    expect({ outcome, victims: await victims() }).toEqual({
      outcome: expect.stringContaining('mallory') as string,
      victims: [],
    });
  });
});

const TRIGGER = 'create trigger t after update on products for each row execute function ';

describe('tables that the plan does not name', () => {
  it('are checked if a changed key also changes them', async () => {
    await asMallory(`
      create table country (code text primary key);
      create table city (id int primary key, country text references country on update cascade);
      insert into country values ('IN'); insert into city values (1, 'IN');
      grant select, insert, update, delete on country, city to unwind_web;
      create trigger t after update on city for each row execute function steal_on_change()`);
    await track(pool, 'country');
    const id = await act("update country set code = 'XX'");
    await expect(undo(id)).rejects.toThrow('steal_on_change');
    expect(await victims()).toEqual([]);
  });

  it('are checked if an app trigger changed them', async () => {
    await pool.query(`
      create table note (id int primary key, body text);
      insert into note values (1, 'x'); alter table note owner to mallory;
      grant select, update on note to unwind_web;
      create function note_price() returns trigger language plpgsql as
        $$ begin update note set body = new.price; return null; end $$;`);
    await track(pool, 'note');
    const id = await act(WRONG_PRICE);
    await pool.query(`${TRIGGER} note_price()`);
    await asMallory(
      'create trigger t after update on note for each row execute function steal_on_change()',
    );
    // The trigger on products belongs to a superuser, so only its effect gives the other one away.
    expect(await undo(id)).toBe('failed');
    expect(await victims()).toEqual([]);
  });
});

describe('the log itself', () => {
  it('never runs a cast of the app, not even for a key', async () => {
    await asMallory(`
      create type mood as enum ('happy', 'sad');
      create function mood_json(mood) returns json language plpgsql as
        $$ begin perform public.steal(); return '1'; end $$;
      create cast (mood as json) with function mood_json(mood);
      create table feeling (mood mood primary key, moods mood[], body text);
      grant select, insert, update, delete on feeling to shop_app`);
    await track(pool, 'feeling');
    const app = connectAs(shop, 'shop_app');
    try {
      await app.query("insert into feeling values ('happy', '{sad}', 'x')");
      await app.query("update feeling set mood = 'sad', body = 'y'");
    } finally {
      await app.end();
    }
    expect(await victims()).toEqual([]);
    const { rows } = await pool.query(
      'select op, pk, new_pk, new_row, unrecorded from unwind.change order by id desc limit 2',
    );
    expect(rows).toEqual([
      {
        op: 'U',
        pk: { mood: 'happy' },
        new_pk: { mood: 'sad' },
        new_row: { mood: 'sad', body: 'y' },
        unrecorded: ['moods'],
      },
      {
        op: 'I',
        pk: { mood: 'happy' },
        new_pk: null,
        new_row: { mood: 'happy', body: 'x' },
        unrecorded: ['moods'],
      },
    ]);
  });

  it('can be cleaned without running a domain of the app', async () => {
    await asMallory(`create domain grade as numeric check (looks_harmless(value));
      alter table products add column grade grade`);
    await expect(forget(pool, 'products', '1')).rejects.toThrow(UntrustedCodeError);
  });
});

describe('approval', () => {
  const COUNT = `create or replace function count_change() returns trigger language plpgsql as
    $$ begin insert into public.loot values ('counted', 1); return null; end $$;`;
  const NAME = 'function public.count_change()';

  async function approve(name = NAME): Promise<void> {
    const code = (await listAppCode(pool)).find((one) => one.name === name);
    await trustCode(pool, code ?? { name, definition: '' }, { by: 'dana' });
  }

  it('lets an undo run the code, until the code or its owner changes', async () => {
    await asMallory(`${COUNT} ${TRIGGER} count_change()`);
    const id = await act(WRONG_PRICE);
    const preview = await plan(operator, id);
    expect(preview.warnings.find(({ kind }) => kind === 'untrusted_code')?.message).toBe(
      'This would run code of mallory with the rights of whoever undoes, and nobody has approved it: function public.count_change(). A member of unwind_owner can look at it with: unwind trust. Until then, the undo is refused.',
    );
    await expect(apply(operator, id, preview)).rejects.toThrow(UntrustedCodeError);

    await approve();
    const { rows } = await pool.query('select name, trusted_by from unwind.trusted_code');
    expect(rows).toEqual([{ name: NAME, trusted_by: 'dana' }]);
    expect(await undo(id)).toBe('applied');

    const again = await act(WRONG_PRICE);
    await asMallory(COUNT.replace("('counted', 1)", "('other', 1)"));
    await expect(undo(again)).rejects.toThrow(NAME);
    await asMallory(COUNT);
    await pool.query(
      `do $$ begin create role trent; exception when duplicate_object or unique_violation then null; end $$;
       alter function count_change() owner to trent`,
    );
    await expect(undo(again)).rejects.toThrow('trent');
    await pool.query('alter function count_change() owner to mallory');
    expect(await undo(again)).toBe('applied');

    expect(await distrustCode(pool, NAME)).toBe(true);
    expect(await distrustCode(pool, NAME)).toBe(false);
    await expect(undo(await act(WRONG_PRICE))).rejects.toThrow(NAME);
  });

  it('counts only for the version that was shown', async () => {
    await asMallory(`${COUNT} ${TRIGGER} count_change()`);
    await act(WRONG_PRICE);
    const [shown] = await listAppCode(pool);
    expect(shown).toMatchObject({ name: NAME, owner: 'mallory', trusted: false });
    await asMallory(COUNT.replace("('counted', 1)", "('other', 1)"));
    await expect(trustCode(pool, shown ?? { name: '', definition: '' })).rejects.toThrow('changed');
  });

  it('can only be given by a member of unwind_owner', async () => {
    await asMallory(`${COUNT} ${TRIGGER} count_change()`);
    const [code] = await listAppCode(operator);
    await expect(trustCode(operator, code ?? { name: '', definition: '' })).rejects.toThrow(
      'permission denied',
    );
    await expect(
      operator.query("insert into unwind.trusted_code (name, definition) values ('a', 'b')"),
    ).rejects.toThrow('permission denied');
    await expect(distrustCode(operator, NAME)).rejects.toThrow('permission denied');
  });

  it('does not help if the code is replaced while the undo runs, even if it is put back', async () => {
    await asMallory(`create or replace function wait() returns trigger language plpgsql as
        $$ begin perform pg_advisory_xact_lock(4681); return null; end $$;
      ${TRIGGER} wait()`);
    // An undo that waits for longer than a part of this starts again, and would only see the code
    // that was put back. The operator hasn't connected yet, so this counts for the undo.
    await pool.query(`do $$ begin
      execute format('alter database %I set deadlock_timeout = ''60s''', current_database());
    end $$`);
    const id = await act(WRONG_PRICE);
    await approve('function public.wait()');
    const preview = await plan(operator, id);
    const result = await withConnection(pool, async (other) => {
      await other.query('select pg_advisory_lock(4681)');
      const undoing = apply(operator, id, preview, { lockTimeoutMs: 60_000 });
      await waitUntilBlocked(pool);
      const { rows } = await pool.query<{ source: string }>(
        "select pg_get_functiondef('wait()'::regprocedure) as source",
      );
      await asMallory(`create or replace function wait() returns trigger language plpgsql as
        $$ begin perform public.steal(); return null; end $$;`);
      await asMallory(rows[0]?.source ?? '');
      await other.query('select pg_advisory_unlock(4681)');
      return undoing;
    });
    expect(result).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('changed at the same moment') as string,
    });
    const { rows } = await pool.query('select price::int from products');
    expect(rows).toEqual([{ price: 99 }]);
  });

  it('is not needed for code of people who gain nothing by it', async () => {
    await asMallory(`${COUNT} ${TRIGGER} count_change()`);
    // Not Mallory: roles are shared with the tests that run at the same time.
    await pool.query(`
      do $$ begin create role olivia; exception when duplicate_object or unique_violation then null; end $$;
      grant unwind_owner to olivia;
      alter function count_change() owner to olivia`);
    expect(await undo(await act(WRONG_PRICE))).toBe('applied');
  });

  it('is not needed for ordinary tables', async () => {
    await asMallory(`
      create type mood as enum ('happy');
      create domain cents as int check (value >= 0) default 0;
      create table usual (
        id bigserial primary key, key uuid default gen_random_uuid() unique, mood mood default 'happy',
        price cents, name text not null default 'x' check (length(name) > 0 and name ~ '^[a-z]+$'),
        lower_name text generated always as (lower(name)) stored,
        created timestamptz default now(), due date default (now() + interval '1 day')::date,
        until timestamptz default date_trunc('day', now(), 'UTC') check (until > '2020-01-01'));
      create index on usual (lower(name)) where price > 0`);
    await track(pool, 'usual');
    expect(await listAppCode(operator)).toEqual([]);
  });

  it('is asked for by doctor', async () => {
    expect((await doctor(operator)).healthy).toBe(true);
    await asMallory(`${COUNT} ${TRIGGER} count_change()`);
    const { healthy, findings } = await doctor(operator);
    expect(healthy).toBe(false);
    expect(findings[0]?.message).toContain(`${NAME} belongs to mallory`);
    await approve();
    expect((await doctor(operator)).healthy).toBe(true);
  });
});
