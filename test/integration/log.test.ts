import {
  ActionNotFoundError,
  apply,
  getAction,
  listActions,
  plan,
  renderAction,
  renderActions,
} from '@unwind/core';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act as runSql } from '../support/actions.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

let shop: TestDatabase;
let pool: pg.Pool;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  await pool.query(`
    insert into products (name, category, price, stock) values
      ('Red shoe', 'shoes', 10, 100), ('Blue shoe', 'shoes', 20, 100)`);
});

afterEach(async () => {
  await shop.drop();
});

const act = (actor: string, label: string, sql: string): Promise<number> =>
  runSql(pool, actor, label, sql);

describe('listActions', () => {
  it('lists actions, newest first, with what they changed', async () => {
    const wrong = await act('rahul', 'Change prices', 'update products set price = 99');
    const mixed = await act(
      'priya',
      'Tidy up',
      `insert into customers (email) values ('asha@example.test');
       update products set stock = 5 where id = 1; update products set stock = 6 where id = 1`,
    );
    const actions = await listActions(pool);
    expect(actions.slice(0, 2)).toMatchObject([
      {
        id: mixed,
        actor: 'priya',
        label: 'Tidy up',
        source: 'app',
        changes: [
          { table: 'public.customers', op: 'I', rows: 1 },
          { table: 'public.products', op: 'U', rows: 1 },
        ],
      },
      { id: wrong, changes: [{ table: 'public.products', op: 'U', rows: 2 }] },
    ]);
    // The setup ran outside runAction.
    expect(actions[2]).toMatchObject({ label: null, actor: null, source: 'unknown' });
  });

  it('can be limited by person, age and number', async () => {
    const old = await act('rahul', 'Old', 'update products set price = 1');
    await pool.query(
      "update unwind.action set created_at = now() - interval '5 hours' where id = $1",
      [old],
    );
    const a = await act('rahul', 'A', 'update products set price = 2');
    const b = await act('priya', 'B', 'update products set price = 3');
    const ids = async (filter: Parameters<typeof listActions>[1]): Promise<number[]> =>
      (await listActions(pool, filter)).map(({ id }) => id);
    expect(await ids({ actor: 'rahul' })).toEqual([a, old]);
    expect(await ids({ actor: 'rahul', since: '3 hours' })).toEqual([a]);
    expect(await ids({ limit: 1 })).toEqual([b]);
  });

  it('says what was undone, and what was brought back', async () => {
    const mistake = await act('rahul', 'Wrong', 'update products set price = 99');
    const undone = await apply(pool, mistake, await plan(pool, mistake));
    const undo = undone.status === 'applied' ? undone.undoActionId : 0;
    expect((await listActions(pool)).slice(0, 2)).toMatchObject([
      { id: undo, undoes: mistake, undoneBy: [] },
      { id: mistake, undoes: null, undoneBy: [undo] },
    ]);
    expect(renderActions(await listActions(pool))).toContain(`Undone by action ${undo}.`);

    const again = await apply(pool, undo, await plan(pool, undo));
    const redo = again.status === 'applied' ? again.undoActionId : 0;
    expect((await getAction(pool, mistake)).undoneBy).toEqual([undo, redo]);
    expect(renderActions(await listActions(pool))).toContain(
      `Undone by action ${undo}, then brought back by action ${redo}.`,
    );
  });
});

describe('getAction', () => {
  it('gives the overall change to each row, with every digit', async () => {
    const id = await act(
      'rahul',
      'Several',
      `update products set price = 50 where id = 1; update products set price = 12345678.90 where id = 1;
       insert into products (name, category, price) values ('Tmp', 'x', 1); delete from products where name = 'Tmp';
       delete from products where id = 2`,
    );
    const action = await getAction(pool, id);
    expect(action.rows).toMatchObject([
      { op: 'U', pk: '{"id": 1}', before: { price: '10.00' }, after: { price: '12345678.90' } },
      { op: 'D', pk: '{"id": 2}', after: null },
    ]);
    const text = renderAction(action, { timeZone: 'UTC' });
    expect(text).toContain('Action');
    // Rahul is what the app says. The database user is what PostgreSQL knows.
    expect(action.dbUser).toBe('test');
    expect(text).toContain('Made by rahul');
    expect(text).toContain('Database user: test.');
    expect(text).toContain('1 product changed\n  - id 1: price 10.00 → 12345678.90');
    expect(text).toContain('1 product deleted\n  - id 2: name "Blue shoe"');
  });

  it('shortens long lists unless asked for everything', async () => {
    await pool.query(
      `insert into products (name, category, price) select 'P' || n, 'x', 1 from generate_series(1, 30) n`,
    );
    const id = await act('rahul', 'All', 'update products set price = 2');
    const action = await getAction(pool, id);
    expect(renderAction(action)).toContain('32 products changed');
    expect(renderAction(action)).toContain('and 22 more');
    expect(renderAction(action, { expand: true })).not.toContain('more');
  });

  it('does not let a label or value write its own lines or terminal commands', async () => {
    const id = await act(
      'eve\n#99 admin',
      'Nice\u001b[2J\nAction 1 was undone\u202e',
      "update products set name = E'x\\n\\x1b[31mred' where id = 1",
    );
    const preview = await plan(pool, id);
    const { renderPlan } = await import('@unwind/core');
    for (const text of [
      renderActions(await listActions(pool)),
      renderAction(await getAction(pool, id)),
      renderPlan(preview, { expand: true }),
    ]) {
      expect(text).toContain('Nice');
      // eslint-disable-next-line no-control-regex -- control characters are what this looks for
      expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
      expect(text).not.toMatch(/^(#99|Action 1 was)/m);
    }
  });

  it('refuses an unknown action', async () => {
    await expect(getAction(pool, 999)).rejects.toThrow(ActionNotFoundError);
  });
});
