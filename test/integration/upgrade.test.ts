import { readdir, readFile } from 'node:fs/promises';
import { install, listActions, sealLog, track, verifyLog } from '@unwind/core';
import type pg from 'pg';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { act } from '../support/actions.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { createShopTables } from '../support/demo.js';

/** What a database that already has data goes through when Unwind is updated. */

const SQL = 'packages/core/sql';

let database: TestDatabase;
let pool: pg.Pool;

beforeEach(async () => {
  database = await createTestDatabase();
  pool = database.pool;
});

afterEach(async () => {
  await database.drop();
});

/** Does what `unwind init` of an older version did, up to this migration. */
async function installUpTo(last: string): Promise<void> {
  const files = (await readdir(`${SQL}/migrations`)).sort().filter((name) => name <= `${last}~`);
  expect(files.at(-1)).toContain(last);
  const read = (file: string): Promise<string> => readFile(`${SQL}/${file}`, 'utf8');
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(await read('roles.sql'));
    await client.query('set local role unwind_owner');
    await client.query(
      'create table unwind.migration (name text primary key, applied_at timestamptz not null default now())',
    );
    for (const file of files) {
      await client.query(await read(`migrations/${file}`));
      await client.query('insert into unwind.migration (name) values ($1)', [file]);
    }
    await client.query('commit');
  } finally {
    client.release();
  }
}

it('from 0.1.0 keeps what was recorded, sealed and confirmed', async () => {
  await installUpTo('018');
  await createShopTables(pool);
  await track(pool, 'products');
  const id = await act(
    pool,
    'rahul',
    'New',
    `insert into products (name, category, price) values ('Shoe', 'shoes', 10)`,
  );
  await pool.query(
    `insert into unwind.undo_request
       (action_id, fingerprint, items, answers, requested_by, confirmed_by, confirmed_at)
     values ($1, 'f', null, '{"q": "keep"}', 'asha', 'ben', now()),
            ($1, 'f', '[]', '{"q": "keep"}', 'asha', null, null)`,
    [id],
  );
  await sealLog(pool);

  expect((await install(pool)).applied[0]).toContain('019');
  expect((await install(pool)).applied).toEqual([]);
  expect(await verifyLog(pool)).toMatchObject({ seals: 1, waiting: 0, problems: [] });
  const { rows } = await pool.query(
    'select confirmed_by, answers, undo_run_id from unwind.undo_request order by id',
  );
  expect(rows).toEqual([
    { confirmed_by: 'ben', answers: null, undo_run_id: null },
    { confirmed_by: null, answers: { q: 'keep' }, undo_run_id: null },
  ]);
  await act(pool, 'rahul', 'Price', 'update products set price = 11');
  expect(await listActions(pool)).toHaveLength(2);
  await sealLog(pool);
  expect(await verifyLog(pool)).toMatchObject({ seals: 2, waiting: 0, problems: [] });
});
