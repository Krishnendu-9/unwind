import { addAccount, listActions } from '@unwind/core';
import { createServer } from '../support/contract.js';
import pg from 'pg';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { act } from '../support/actions.js';
import { withConnection } from '../support/blocking.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

/** The list counts the rows of every action in it, so it can be as much work as a preview. */

let shop: TestDatabase;
let pool: pg.Pool;
let server: Awaited<ReturnType<typeof createServer>>;
let people: string[];

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  server = await createServer(pool, { webRoot: 'packages/web' });
  people = await Promise.all(
    Array.from({ length: 8 }, (_, n) => addAccount(pool, { name: `p${n}`, role: 'viewer' })),
  );
  await act(pool, 'rahul', 'New', `insert into customers (email) values ('asha@example.test')`);
});

afterEach(async () => {
  await server.close();
  await shop.drop();
});

type Reply = Awaited<ReturnType<typeof server.inject>>;

const get = async (secret: string | undefined, path = '/api/actions'): Promise<Reply> =>
  await server.inject({ url: path, headers: { authorization: `Bearer ${secret ?? ''}` } });

const countHeld = async (): Promise<number> =>
  (
    await pool.query(`select from pg_stat_activity
      where datname = current_database() and wait_event = 'PgSleep'`)
  ).rowCount ?? 0;
const soon = { timeout: 20_000 };

/** Makes every list wait for as long as `during` runs. */
async function whileHeldUp(during: () => Promise<void>): Promise<void> {
  await pool.query(`
    create function unwind.hold() returns boolean language plpgsql as $$ begin
      while not pg_try_advisory_xact_lock_shared(44) loop perform pg_sleep(0.05); end loop;
      return true;
    end $$;
    alter table unwind.change rename to change_itself;
    create view unwind.change as select c.* from unwind.change_itself c, unwind.hold()`);
  await withConnection(pool, async (holder) => {
    await holder.query('begin');
    await holder.query('select pg_advisory_xact_lock(44)');
    await during();
  });
}

it('leaves connections for everything else, however many people ask for it', async () => {
  let lists: Promise<Reply>[] = [];
  await whileHeldUp(async () => {
    lists = people.flatMap((secret) => [get(secret), get(secret)]);
    await expect.poll(countHeld, soon).toBe(3);
    for (const path of ['/api/me', '/api/rules']) {
      expect((await get(people[0], path)).statusCode, path).toBe(200);
    }
    expect(await countHeld()).toBe(3);
  });
  for (const reply of await Promise.all(lists)) {
    expect(reply.statusCode).toBe(200);
  }
});

it('is refused to an account that asks again and again without waiting for the answer', async () => {
  const [eager, other] = people;
  let lists: Promise<Reply>[] = [];
  await whileHeldUp(async () => {
    lists = Array.from({ length: 8 }, () => get(eager));
    await expect.poll(countHeld, soon).toBe(1);
    lists.push(get(other));
    await expect.poll(countHeld, soon).toBe(2);
  });
  const statuses = (await Promise.all(lists)).map(({ statusCode }) => statusCode);
  expect(statuses.filter((status) => status === 429)).toHaveLength(2);
  expect(statuses.filter((status) => status === 200)).toHaveLength(7);
  expect(statuses.at(-1)).toBe(200);
});

it('stops in the database as soon as the caller leaves', async () => {
  const address = await server.listen({ port: 0, host: '127.0.0.1' });
  await whileHeldUp(async () => {
    const visitor = new AbortController();
    const left = fetch(`${address}/api/actions`, {
      headers: { authorization: `Bearer ${people[0] ?? ''}` },
      signal: visitor.signal,
    });
    const gone = expect(left).rejects.toThrow('aborted');
    await expect.poll(countHeld, soon).toBe(1);
    visitor.abort();
    await gone;
    await expect.poll(countHeld, soon).toBe(0);
  });
});

it('finds what one person did without reading what everyone else did', async () => {
  const id = await act(
    pool,
    'priya',
    'Rename',
    `update customers set email = 'ben@example.test' where id = 1`,
  );
  await pool.query(`
    insert into unwind.action (txid, xact_start, actor)
      select n::text::xid8, now() - interval '1 day', 'shop' from generate_series(1, 20000) n;
    analyze unwind.action`);
  const one = new pg.Pool({ connectionString: shop.url, max: 1 });
  try {
    const rowsRead = async (): Promise<number> => {
      await one.query('select pg_stat_force_next_flush()');
      const { rows } = await one.query<{ n: number }>(
        `select (seq_tup_read + idx_tup_fetch)::int as n from pg_stat_user_tables
         where relid = 'unwind.action'::regclass`,
      );
      return rows[0]?.n ?? NaN;
    };
    const before = await rowsRead();
    expect((await listActions(one, { actor: 'priya' })).map((action) => action.id)).toEqual([id]);
    expect((await rowsRead()) - before).toBeLessThan(100);
  } finally {
    await one.end();
  }
});
