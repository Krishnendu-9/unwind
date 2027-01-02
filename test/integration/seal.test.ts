import { randomUUID } from 'node:crypto';
import {
  addAccount,
  addRule,
  apply,
  findUndoRequest,
  forget,
  plan,
  prune,
  readSealLines,
  renderSealReport,
  requestUndo,
  scrub,
  sealLine,
  sealLog,
  verifyLog,
  type SealReport,
} from '@unwind/core';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act as runSql, placeOrder } from '../support/actions.js';
import { withConnection } from '../support/blocking.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

let shop: TestDatabase;
let pool: pg.Pool;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  await act(`
    insert into products (name, category, price, stock) values
      ('Red shoe', 'shoes', 10, 100), ('Blue shoe', 'shoes', 20, 100);
    insert into customers (email) values ('asha@example.test'), ('ben@example.test')`);
});

afterEach(async () => {
  await shop.drop();
});

const act = (sql: string, label = 'Action'): Promise<number> => runSql(pool, 'rahul', label, sql);

async function count(sql: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(`select count(*)::int as n from ${sql}`);
  return rows[0]?.n ?? -1;
}

/** What is wrong, as one text. Empty if nothing is. */
const wrong = ({ problems }: SealReport): string => problems.join('\n');

/** A mistake, its undo and an order, all sealed. Returns the lines that were kept elsewhere. */
async function history(): Promise<string> {
  const mistake = await act('update products set price = 99', 'Wrong price');
  const { rows } = await pool.query<{ id: number }>('select id from products');
  expect(rows).toHaveLength(2);
  expect((await apply(pool, mistake, await plan(pool, mistake))).status).toBe('applied');
  await act(placeOrder(1, 1), 'Order');
  const { seal } = await sealLog(pool);
  expect(seal).not.toBeNull();
  return seal ? sealLine(seal) : '';
}

describe('sealing the log', () => {
  it('covers what is new, and finds nothing wrong with an honest log', async () => {
    expect(await verifyLog(pool)).toMatchObject({ seals: 0, problems: [] });
    const line = await history();
    const first = await verifyLog(pool, { kept: readSealLines(line) });
    expect(first).toMatchObject({ seals: 1, waiting: 0, problems: [], checkedUpTo: 1 });

    const nothing = await sealLog(pool);
    expect(nothing).toMatchObject({ added: 0, seal: { id: 1 } });

    await act('update products set stock = 5');
    expect(await verifyLog(pool)).toMatchObject({ seals: 1, waiting: 3, problems: [] });
    expect(await sealLog(pool)).toMatchObject({ seal: { id: 2, entries: 3 }, added: 3 });
    const second = await verifyLog(pool, { kept: readSealLines(line) });
    expect(second).toMatchObject({ seals: 2, waiting: 0, problems: [], checkedUpTo: 1 });
    expect(second.entries).toBe(first.entries + 3);
  });

  it('gives the same result whatever the settings of a session are', async () => {
    await history();
    await pool.query(`
      do $$ begin execute format('alter database %I set timezone = ''Asia/Kolkata''', current_database());
      execute format('alter database %I set datestyle = ''German''', current_database());
      execute format('alter database %I set default_transaction_isolation = ''serializable''', current_database());
      end $$`);
    await withConnection(shop.pool, async () => Promise.resolve());
    const { default: driver } = await import('pg');
    const other = new driver.Pool({ connectionString: shop.url });
    try {
      expect(wrong(await verifyLog(other))).toBe('');
      await other.query('update products set stock = 1');
      expect((await sealLog(other)).added).toBe(3);
      expect(wrong(await verifyLog(other))).toBe('');
    } finally {
      await other.end();
    }
  });

  it('works in steps if there is a lot', async () => {
    for (let n = 0; n < 5; n += 1) {
      await act(`update products set stock = ${n}`);
    }
    const { seal, added } = await sealLog(pool, { step: 2 });
    expect(seal?.id).toBeGreaterThan(2);
    expect(await verifyLog(pool)).toMatchObject({ entries: added, waiting: 0, problems: [] });
  });

  it('never makes the app wait, and covers a slow transaction once it has ended', async () => {
    await withConnection(pool, async (slow) => {
      await slow.query('begin');
      await slow.query("update customers set email = 'slow@example.test' where id = 1");
      await act('update products set price = 11');
      await withConnection(pool, async (sealer) => {
        await sealer.query('begin isolation level read committed');
        await sealer.query('select * from unwind.add_seal()');
        // The seal isn't finished, and the shop goes on.
        await act('update products set price = 12');
        await sealer.query('commit');
      });
      await slow.query('commit');
    });
    expect(await verifyLog(pool)).toMatchObject({ seals: 1, waiting: 5, problems: [] });
    await sealLog(pool);
    expect(await verifyLog(pool)).toMatchObject({ seals: 2, waiting: 0, problems: [] });
  });

  it('can be done by the operator, who can change nothing about it', async () => {
    await withConnection(pool, async (client) => {
      await client.query('set role unwind_operator');
      await client.query('select * from unwind.add_seal()');
      for (const sql of [
        'update unwind.seal set entries = 0',
        'delete from unwind.sealed_entry',
        'update unwind.sealed_entry set salt = null',
        "insert into unwind.removal (kind, what, removed_by) values ('forget', 'x', 'x')",
        "select unwind.begin_removal('forget', 'x', 'x')",
      ]) {
        await expect(client.query(sql)).rejects.toThrow('permission denied');
      }
      await client.query('reset role');
    });
    expect(await count('unwind.seal')).toBe(1);
  });
});

describe('someone with full rights who changes the log', () => {
  it.each<[what: string, sql: string, found: string | RegExp]>([
    [
      'a value',
      `update unwind.change set new_row = jsonb_set(new_row, '{price}', '10') where id = (select min(id) from unwind.change where op = 'U')`,
      /^Change \d+ .*products.* is not what was sealed/,
    ],
    [
      'who did it',
      "update unwind.action set actor = 'priya' where label = 'Wrong price'",
      /^Action \d+ is not what was sealed/,
    ],
    ['when', "update unwind.action set created_at = now() - interval '1 day'", 'Action'],
    ['the database user', "update unwind.action set db_user = 'priya'", 'Action'],
    [
      'which columns were named',
      "delete from unwind.targeted_column where column_name = 'price'",
      'Action',
    ],
    [
      'one change',
      "delete from unwind.change where op = 'U' and table_name = 'public.products'",
      /^Change \d+ was deleted/,
    ],
    [
      'a whole action',
      `delete from unwind.targeted_column where action_id = 4; delete from unwind.change where action_id = 4;
       delete from unwind.action where id = 4`,
      /^Action 4 was deleted/m,
    ],
    [
      'an old action, by adding a change',
      `insert into unwind.change (action_id, table_name, op, pk, new_row, schema_version)
       values (2, 'public.products', 'I', '{"id": 7}', '{"id": 7}', 1)`,
      /^Change \d+ was added to action 2/,
    ],
    [
      'the past, by adding an action',
      `insert into unwind.action (txid, xact_start, actor, created_at)
       select '5', xact_start, 'priya', created_at from unwind.action where id = 2`,
      /^Action \d+ was added/,
    ],
    ['the plan of an undo', `update unwind.undo_run set requested_by = 'priya'`, 'Undo'],
    [
      'the past, by adding an undo',
      `insert into unwind.undo_run (target_action_id, undo_action_id, plan, status) values (1, 2, '{}', 'applied')`,
      /^Undo \d+ was added/,
    ],
    [
      'what an undo refers to',
      'update unwind.action set undoes_action_id = null',
      'does not agree with',
    ],
    ['a seal', "update unwind.seal set created_at = now() - interval '1 day'", 'Seal 1'],
    ['the list of a seal', 'delete from unwind.sealed_entry where entry_id = 2', 'Seal 1'],
    ['a removal, by claiming one', 'update unwind.sealed_entry set salt = null', /removed/],
    [
      'a removal, by emptying a seal',
      'delete from unwind.sealed_entry; delete from unwind.change; delete from unwind.targeted_column; delete from unwind.undo_run; delete from unwind.action',
      'Seal 1',
    ],
  ])('is noticed: %s', async (_what, sql, found) => {
    await history();
    expect(wrong(await verifyLog(pool))).toBe('');
    await pool.query(sql);
    expect(wrong(await verifyLog(pool))).toMatch(found);
    // Another seal afterwards doesn't cover it up.
    await act('update products set stock = 3');
    await sealLog(pool);
    expect(wrong(await verifyLog(pool))).toMatch(found);
  });

  it('is noticed even after making new seals for everything, but only with a line kept elsewhere', async () => {
    const line = await history();
    await pool.query(`
      update unwind.action set actor = 'priya' where label = 'Wrong price';
      delete from unwind.sealed_entry; delete from unwind.seal`);
    await sealLog(pool);
    const alone = await verifyLog(pool);
    expect(wrong(alone)).toBe('');
    expect(renderSealReport(alone)).toContain('could have replaced');
    const report = await verifyLog(pool, { kept: readSealLines(line) });
    expect(wrong(report)).toMatch(/^Seal 1 is not the one that was kept/);
    await pool.query('delete from unwind.sealed_entry; delete from unwind.seal');
    expect(wrong(await verifyLog(pool, { kept: readSealLines(line) }))).toMatch(
      /^Seal 1 is missing/,
    );
  });
});

describe('the confirmation of a large undo', () => {
  /** Asha asks for it and ben confirms, and everything is sealed. Returns the undone action. */
  async function confirmed(): Promise<number> {
    for (const name of ['asha', 'ben', 'cleo']) {
      await addAccount(pool, { name, role: 'operator' });
    }
    const mistake = await act('update products set price = 99', 'Wrong price');
    const approved = await plan(pool, mistake);
    await requestUndo(pool, mistake, approved, { answers: {}, by: 'asha' });
    const confirms = await findUndoRequest(pool, mistake);
    const done = await apply(pool, mistake, approved, {
      actor: 'ben',
      maxRowsWritten: 1,
      ...(confirms && { confirms }),
    });
    expect(done).toMatchObject({ status: 'applied', askedBy: 'asha' });
    await sealLog(pool);
    return mistake;
  }

  it.each([
    [
      'who asked',
      "update unwind.undo_request set requested_by = 'cleo'",
      /^Confirmation 1 is not what was sealed/,
    ],
    ['who confirmed', "update unwind.undo_request set confirmed_by = 'cleo'", 'Confirmation 1'],
    [
      'that there was one',
      'update unwind.undo_request set undo_run_id = null',
      /^Confirmation 1 was deleted/,
    ],
    ['all of it', 'delete from unwind.undo_request', /^Confirmation 1 was deleted/],
  ])('cannot be changed without being noticed: %s', async (_what, sql, found) => {
    await confirmed();
    expect(wrong(await verifyLog(pool))).toBe('');
    await pool.query(sql);
    expect(wrong(await verifyLog(pool))).toMatch(found);
    await act('update products set stock = 3');
    await sealLog(pool);
    expect(wrong(await verifyLog(pool))).toMatch(found);
  });

  it('cannot be added to an undo that one person did alone', async () => {
    const id = await act('update products set price = 99', 'Wrong price');
    expect((await apply(pool, id, await plan(pool, id), { actor: 'ben' })).status).toBe('applied');
    await sealLog(pool);
    await pool.query(
      `insert into unwind.undo_request
         (action_id, fingerprint, requested_by, confirmed_by, confirmed_at, undo_run_id)
       select target_action_id, 'f', 'asha', 'ben', now(), id from unwind.undo_run`,
    );
    const found = /^Confirmation 1 was added after its undo \d+ was sealed/;
    expect(wrong(await verifyLog(pool))).toMatch(found);
    await sealLog(pool);
    expect(wrong(await verifyLog(pool))).toMatch(found);
  });

  it('goes with the undo when that is pruned', async () => {
    await confirmed();
    await pool.query(`
      update unwind.action set created_at = now() - interval '2 days';
      update unwind.change set created_at = now() - interval '2 days';
      delete from unwind.sealed_entry; delete from unwind.seal`);
    await sealLog(pool);
    await prune(pool, '1 day');
    expect(await count('unwind.undo_request')).toBe(0);
    const report = await verifyLog(pool);
    expect(wrong(report)).toBe('');
    expect(report.removals).toMatchObject([{ kind: 'prune' }]);
  });

  it('holds no row that was erased, and neither does a request that waits', async () => {
    const mistake = await confirmed();
    const another = await act("update customers set email = 'x@example.test' where id = 1");
    const { fingerprint } = await plan(pool, another);
    await requestUndo(
      pool,
      another,
      { fingerprint, items: [{ id: 'ask public.customers {"id": 1}' }] },
      { answers: {}, by: 'asha' },
    );
    await forget(pool, 'customers', '1');
    const { rows } = await pool.query(
      'select action_id::int, items, answers from unwind.undo_request',
    );
    expect(rows).toEqual([{ action_id: mistake, items: null, answers: null }]);
    expect(wrong(await verifyLog(pool))).toBe('');
  });
});

describe('removing data on purpose', () => {
  it('is listed, and not called a problem', async () => {
    const line = await history();
    await forget(pool, 'customers', '1', { by: 'asha' });
    const report = await verifyLog(pool, { kept: readSealLines(line) });
    expect(wrong(report)).toBe('');
    expect(report.removals).toMatchObject([
      { kind: 'forget', what: 'public.customers', by: 'asha', entries: 1 },
    ]);
    expect(renderSealReport(report)).toMatch(/1 sealed entry .*forget.*asha/);
  });

  it('leaves nothing to find out what it was', async () => {
    await history();
    expect(await count('unwind.sealed_entry where salt is null')).toBe(0);
    await forget(pool, 'customers', '1');
    // Without the salt, trying every possible email leads nowhere.
    expect(await count('unwind.sealed_entry where salt is null')).toBe(1);
  });

  it('covers again what a scrub has changed', async () => {
    await history();
    await addRule(pool, { kind: 'redact', table: 'customers', column: 'email' });
    await scrub(pool, 'customers', 'email');
    const report = await verifyLog(pool);
    expect(wrong(report)).toBe('');
    expect(report.waiting).toBeGreaterThan(0);
    await sealLog(pool);
    expect(await verifyLog(pool)).toMatchObject({ waiting: 0, problems: [] });
    await pool.query(
      "update unwind.change set new_row = '{}' where table_name = 'public.customers'",
    );
    expect(wrong(await verifyLog(pool))).toContain('is not what was sealed');
  });

  it('gives back the space once everything under a seal is gone', async () => {
    const line = await history();
    // Nothing may look at the age of sealed entries, so the clock is turned forward here.
    await pool.query(`
      update unwind.action set created_at = created_at - interval '40 days', xact_start = xact_start - interval '40 days';
      update unwind.change set created_at = created_at - interval '40 days';
      update unwind.undo_run set created_at = created_at - interval '40 days'`);
    await act('update products set stock = 3');
    await prune(pool, '30 days');
    expect(await count('unwind.sealed_entry')).toBe(0);
    const report = await verifyLog(pool, { kept: readSealLines(line) });
    expect(wrong(report)).toBe('');
    expect(report.removals).toMatchObject([{ kind: 'prune' }]);
    await sealLog(pool);
    expect(await verifyLog(pool)).toMatchObject({ seals: 2, waiting: 0, problems: [] });
  });

  it('mentions a prune in several steps only once', async () => {
    for (let n = 0; n < 6; n++) {
      await act('update products set stock = stock - 1');
    }
    await sealLog(pool);
    await pool.query(`update unwind.action set created_at = created_at - interval '40 days', xact_start = xact_start - interval '40 days';
      update unwind.change set created_at = created_at - interval '40 days'`);
    await prune(pool, '30 days', { step: 2 });
    const report = await verifyLog(pool);
    expect(wrong(report)).toBe('');
    expect(report.removals.length).toBeGreaterThan(2);
    const entries = report.removals.reduce((sum, removal) => sum + removal.entries, 0);
    const text = renderSealReport(report);
    expect(text.match(/prune/g)).toHaveLength(1);
    expect(text).toContain(`${entries} sealed entries were removed or changed by prune`);
    expect(text).toContain(`, in ${report.removals.length} steps`);
  });

  it('does not take much longer for a large log', async () => {
    await act(
      "insert into products (name, category, price) select 'P' || n, 'x', 1 from generate_series(1, 20000) n",
    );
    await pool.query(`update unwind.action set created_at = created_at - interval '40 days', xact_start = xact_start - interval '40 days';
      update unwind.change set created_at = created_at - interval '40 days'`);
    await sealLog(pool);
    // Comparing every entry with every other one would take minutes.
    await prune(pool, '30 days');
    expect(await count('unwind.sealed_entry')).toBe(0);
    expect(wrong(await verifyLog(pool))).toBe('');
  });

  it('cannot be used to hide a number that is wrong', async () => {
    await history();
    await forget(pool, 'customers', '1');
    await sealLog(pool);
    await pool.query("update unwind.removal set what = 'public.orders'");
    expect(wrong(await verifyLog(pool))).toMatch(/^Removal 1 is not what was sealed/);
    await pool.query("update unwind.removal set what = 'public.customers'");
    await pool.query(`
      update unwind.sealed_entry set salt = null, removal_id = 1 where source = 'change';
      delete from unwind.change`);
    expect(wrong(await verifyLog(pool))).toContain('removed');
  });

  it('counts as tampering without a record of it', async () => {
    await history();
    await pool.query("delete from unwind.change where table_name = 'public.customers'");
    await prune(pool, '30 days');
    expect(wrong(await verifyLog(pool))).toMatch(/^Change \d+ was deleted/);
  });
});

it('reads only its own lines from a file, and says if there are none', () => {
  const seal = { id: 12, at: '2026-12-29T10:00:00.000001Z', entries: 3, hash: 'ab'.repeat(32) };
  const text = `# my seals\r\n${sealLine(seal)}\r\n\r\n${sealLine({ ...seal, id: 13 })}`;
  expect(readSealLines(text).map(({ id, hash }) => [id, hash])).toEqual([
    [12, seal.hash],
    [13, seal.hash],
  ]);
  expect(() => readSealLines(randomUUID())).toThrow('no seals');
  expect(() => readSealLines(sealLine(seal).slice(0, -1))).toThrow('no seals');
});
