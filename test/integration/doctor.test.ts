import {
  describeError,
  doctor,
  getAction,
  install,
  listActions,
  plan,
  renderDoctor,
  runMigration,
  track,
  type Finding,
} from '@unwind/core';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from '../support/actions.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

let shop: TestDatabase;
let pool: pg.Pool;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
});

afterEach(async () => {
  await shop.drop();
});

async function findings(level: Finding['level']): Promise<string[]> {
  return (await doctor(pool)).findings
    .filter((finding) => finding.level === level)
    .map(({ message }) => message);
}

describe('doctor', () => {
  it('finds nothing wrong with a fresh demo shop, and describes the log', async () => {
    await act(pool, 'rahul', 'Add', "insert into customers (email) values ('asha@example.test')");
    const report = await doctor(pool);
    expect(report.healthy).toBe(true);
    expect(report.findings.filter(({ level }) => level !== 'info')).toEqual([]);
    expect(report.log).toMatchObject({ actions: 1, changes: 1 });
    expect(report.log?.bytes).toBeGreaterThan(0);
    expect(renderDoctor(report)).toContain('No problems found.');
  });

  it('is not needed to learn that the database is older than the code', async () => {
    const id = await act(pool, 'rahul', 'Add', "insert into customers (email) values ('a@b.test')");
    // As it was before migration 010, which is also before the view of 016.
    await pool.query(`
      drop view unwind.log_entry;
      alter table unwind.action drop column db_user;
      alter table unwind.change drop column unrecorded`);
    for (const attempt of [
      () => listActions(pool),
      () => getAction(pool, id),
      () => plan(pool, id),
    ]) {
      const error: unknown = await attempt().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(describeError(error)).toContain('unwind init');
    }
  });

  it('names untracked tables, and tables without a primary key', async () => {
    await pool.query(
      'create table coupons (code text primary key); create table notes (body text)',
    );
    await pool.query('create table parts (id int primary key) partition by range (id)');
    const warnings = await findings('warning');
    expect(warnings).toEqual([
      expect.stringContaining('public.coupons'),
      expect.stringContaining('public.notes'),
      expect.stringContaining('public.parts'),
    ]);
    expect((await doctor(pool)).healthy).toBe(true);
  });

  it.each([
    ['missing', 'drop trigger "00_unwind_capture" on products'],
    ['disabled', 'alter table products disable trigger "00_unwind_capture"'],
    ['disabled', 'alter table products disable trigger all'],
  ])('notices %s triggers, and track repairs them: %s', async (_what, sql) => {
    // Without the event trigger, which would repair them straight away.
    await pool.query('drop event trigger unwind_on_alter');
    await pool.query(sql);
    expect(await findings('problem')).toEqual([
      expect.stringMatching(/public\.products.*not being recorded/),
    ]);
    expect((await doctor(pool)).healthy).toBe(false);
    await track(pool, 'products');
    expect(await findings('problem')).toEqual([]);
  });

  it('notices a table that changed without Unwind being told', async () => {
    await pool.query('drop event trigger unwind_on_alter');
    await pool.query('alter table products add column note text');
    expect(await findings('problem')).toContainEqual(
      expect.stringContaining('public.products: its columns changed'),
    );
  });

  it('notices rules about things that are gone', async () => {
    await runMigration(pool, ['products'], (tx) =>
      tx.query('alter table products drop column updated_at'),
    );
    expect(await findings('warning')).toContainEqual(
      expect.stringContaining('products.updated_at'),
    );
  });

  it('lists what could not be recorded', async () => {
    await track(pool, 'orders', { allowTruncate: true });
    await pool.query('truncate orders');
    expect(await findings('warning')).toEqual([
      expect.stringMatching(/public\.orders was emptied with TRUNCATE/),
    ]);
  });

  it('notices missing migrations', async () => {
    await pool.query("delete from unwind.migration where name like '007%'");
    const report = await doctor(pool);
    expect(report.healthy).toBe(false);
    expect(report.findings).toEqual([
      {
        level: 'problem',
        message: 'Unwind was updated, but this database was not.',
        advice: 'Run: unwind init',
      },
    ]);
  });

  it('works for the operator', async () => {
    const operator = new pg.Pool({
      connectionString: shop.url,
      options: '-c role=unwind_operator',
    });
    try {
      expect((await doctor(operator)).healthy).toBe(true);
    } finally {
      await operator.end();
    }
  });
});

it('says so if Unwind is not installed', async () => {
  const empty = await createTestDatabase();
  try {
    const report = await doctor(empty.pool);
    expect(report.healthy).toBe(false);
    expect(renderDoctor(report)).toContain('not installed');
    await install(empty.pool);
    expect((await doctor(empty.pool)).healthy).toBe(true);
  } finally {
    await empty.drop();
  }
});
