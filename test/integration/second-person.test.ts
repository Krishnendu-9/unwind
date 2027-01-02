import { readFile } from 'node:fs/promises';
import { addAccount, apply, findUndoRequest, plan, removeAccount } from '@unwind/core';
import type { ApplyResponse, PreviewResponse } from '@unwind/server';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, placeOrder } from '../support/actions.js';
import { createServer } from '../support/contract.js';
import type { TestDatabase } from '../support/database.js';
import { withConnection } from '../support/blocking.js';
import { connectAs, createDemoShop } from '../support/demo.js';

/** Large undos need two people, if the server was started that way. */

let shop: TestDatabase;
let pool: pg.Pool;
let limited: pg.Pool;
let server: Awaited<ReturnType<typeof createServer>>;
const tokens: Record<string, string> = {};

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  await pool.query(await readFile('demo/roles.sql', 'utf8'));
  await pool.query(`
    insert into products (name, category, price, stock)
      select 'Shoe ' || n, 'shoes', 10, 100 from generate_series(1, 5) n;
    insert into customers (email) values ('asha@example.test')`);
  for (const [name, role] of [
    ['asha', 'operator'],
    ['ben', 'operator'],
    ['vera', 'viewer'],
  ] as const) {
    tokens[name] = await addAccount(pool, { name, role });
  }
  // With the rights that the server has in real life.
  limited = connectAs(shop, 'unwind_web');
  server = await createServer(limited, { webRoot: 'packages/web', secondPersonOver: 3 });
});

afterEach(async () => {
  await server.close();
  await limited.end();
  await shop.drop();
});

async function post(
  name: string,
  path: string,
  payload?: object,
): Promise<{ status: number; body: unknown }> {
  const reply = await server.inject({
    method: 'POST',
    url: `/api/actions/${path}`,
    headers: { authorization: `Bearer ${tokens[name] ?? ''}` },
    ...(payload && { payload }),
  });
  return { status: reply.statusCode, body: reply.json() };
}
const preview = async (name: string, id: number): Promise<PreviewResponse> =>
  (await post(name, `${id}/plan`)).body as PreviewResponse;
async function undo(
  name: string,
  id: number,
  view: PreviewResponse,
  answers: object = {},
): Promise<{ status: number; body: ApplyResponse }> {
  const { status, body } = await post(name, `${id}/apply`, {
    fingerprint: view.fingerprint,
    items: view.questions.flatMap(({ itemIds }) => itemIds),
    answers,
  });
  return { status, body: body as ApplyResponse };
}
const wrongPrice = (where = 'true'): Promise<number> =>
  act(pool, 'rahul', 'Wrong price', `update products set price = 99 where ${where}`);
const prices = async (): Promise<number[]> =>
  (
    await pool.query<{ price: number }>('select price::float8 as price from products order by id')
  ).rows.map(({ price }) => price);
const WRONG = [99, 99, 99, 99, 99];
const RIGHT = [10, 10, 10, 10, 10];

describe('a large undo', () => {
  it('waits until someone else confirms it', async () => {
    const id = await wrongPrice();
    const asked = await undo('asha', id, await preview('asha', id));
    expect(asked.status).toBe(202);
    expect(asked.body.result).toMatchObject({ status: 'needs_second_person', undoActionId: null });
    expect(asked.body.result.message).toContain('5 rows');
    expect(await prices()).toEqual(WRONG);

    // Asking twice isn't a second person.
    expect((await preview('asha', id)).request).toMatchObject({ by: 'asha', own: true });
    expect((await undo('asha', id, await preview('asha', id))).status).toBe(202);
    const view = await preview('ben', id);
    expect(view.request).toMatchObject({ by: 'asha', own: false });
    const done = await undo('ben', id, view);
    expect(done.status).toBe(200);
    expect(done.body.result).toMatchObject({ status: 'applied' });
    expect(done.body.result.info).toContain('Asked for by asha, and confirmed by ben');
    expect(await prices()).toEqual(RIGHT);
    const { rows } = await pool.query(
      `select requested_by, confirmed_by from unwind.undo_request where confirmed_by is not null`,
    );
    expect(rows).toEqual([{ requested_by: 'asha', confirmed_by: 'ben' }]);
  });

  it('counts what the answers add', async () => {
    const id = await wrongPrice('id <= 2');
    for (let n = 0; n < 2; n++) {
      await act(pool, 'shop', 'Order', placeOrder(1, 1));
    }
    const view = await preview('asha', id);
    const [question] = view.questions;
    // Two prices are few enough. With the two orders, it is one too many.
    const more = await undo('asha', id, view, { [question?.id ?? '']: 'restore' });
    expect(more.status).toBe(202);
    expect((await undo('asha', id, view)).status).toBe(200);
  });

  it('needs both to agree on every answer', async () => {
    const id = await wrongPrice();
    await act(pool, 'shop', 'Order', placeOrder(1, 1));
    const view = await preview('asha', id);
    const q = view.questions[0]?.id ?? '';
    await undo('asha', id, view, { [q]: 'keep' });
    const seen = await preview('ben', id);
    expect(seen.request?.answers).toEqual({ [q]: 'keep' });
    // Ben decides otherwise, so now it is his request, and asha has to confirm.
    expect((await undo('ben', id, seen, { [q]: 'restore' })).status).toBe(202);
    const again = await preview('asha', id);
    expect(again.request).toMatchObject({ by: 'ben', answers: { [q]: 'restore' } });
    expect((await undo('asha', id, again, { [q]: 'restore' })).status).toBe(200);
    const { rows } = await pool.query('select unit_price::float8 as price from orders');
    expect(rows).toEqual([{ price: 10 }]);
  });

  it('needs both to agree on single rows too', async () => {
    const id = await wrongPrice();
    for (let n = 0; n < 3; n++) {
      await act(pool, 'shop', 'Order', placeOrder(1, 1));
    }
    const paid = async (): Promise<number[]> =>
      (
        await pool.query<{ price: number }>(
          'select unit_price::float8 as price from orders order by id',
        )
      ).rows.map(({ price }) => price);
    const view = await preview('asha', id);
    const [question] = view.questions;
    const q = question?.id ?? '';
    const [first = '', second = ''] = question?.itemIds ?? [];
    await undo('asha', id, view, { [q]: 'restore', [first]: 'keep' });

    // Ben leaves out the row that asha wants to keep, so he asks for something else.
    expect((await undo('ben', id, await preview('ben', id), { [q]: 'restore' })).status).toBe(202);
    expect(await paid()).toEqual([99, 99, 99]);
    // And the other way round, with another row.
    const other = { [q]: 'restore', [second]: 'keep' } as const;
    expect((await undo('asha', id, await preview('asha', id), other)).status).toBe(202);
    expect(await paid()).toEqual([99, 99, 99]);

    expect((await undo('ben', id, await preview('ben', id), other)).status).toBe(200);
    expect((await paid()).sort((a, b) => a - b)).toEqual([10, 10, 99]);
  });

  it('can be confirmed without repeating answers that change nothing', async () => {
    const id = await wrongPrice();
    await act(pool, 'shop', 'Order', placeOrder(1, 1));
    const view = await preview('asha', id);
    const [question] = view.questions;
    await undo('asha', id, view, {
      [question?.id ?? '']: 'keep',
      [question?.itemIds[0] ?? '']: 'keep',
    });
    expect((await undo('ben', id, await preview('ben', id))).status).toBe(200);
  });

  it('can still be confirmed after one more order with the wrong price', async () => {
    const id = await wrongPrice();
    await undo('asha', id, await preview('asha', id));
    await act(pool, 'shop', 'Order', placeOrder(1, 1));
    const view = await preview('ben', id);
    expect(view.request).toMatchObject({ by: 'asha' });
    const done = await undo('ben', id, view);
    expect(done.status).toBe(200);
    expect(done.body.result.info.join()).toContain('1 order was saved after the preview');
  });

  it('has to be asked for again if something important changed', async () => {
    const id = await wrongPrice();
    await undo('asha', id, await preview('asha', id));
    await act(pool, 'priya', 'New price', 'update products set price = 15 where id = 1');
    const view = await preview('ben', id);
    expect(view.request).toBeNull();
    expect((await undo('ben', id, view)).status).toBe(202);
    expect(await prices()).toEqual([15, 99, 99, 99, 99]);
  });

  it('does not count a request of someone who was removed, or an old one', async () => {
    const id = await wrongPrice();
    await undo('asha', id, await preview('asha', id));
    await pool.query("update unwind.undo_request set requested_at = now() - interval '25 hours'");
    expect((await preview('ben', id)).request).toBeNull();
    await undo('asha', id, await preview('asha', id));
    await removeAccount(pool, 'asha');
    const view = await preview('ben', id);
    expect(view.request).toBeNull();
    expect((await undo('ben', id, view)).status).toBe(202);
    expect(await prices()).toEqual(WRONG);
  });

  it('still waits to be confirmed if it could not be carried out', async () => {
    const id = await wrongPrice();
    await undo('asha', id, await preview('asha', id));
    const view = await preview('ben', id);
    await withConnection(pool, async (customer) => {
      await customer.query('begin; update products set stock = stock - 1 where id = 3');
      const failed = await undo('ben', id, view);
      expect(failed.status).toBe(409);
      expect(failed.body.result).toMatchObject({ status: 'failed' });
      // Nothing was confirmed, so nothing may say that it was.
      expect(failed.body.result.info.join()).not.toContain('confirmed by');
    });
    const { rows } = await pool.query('select confirmed_by from unwind.undo_request');
    expect(rows).toEqual([{ confirmed_by: null }]);

    // Asha doesn't have to ask again.
    const again = await preview('ben', id);
    expect(again.request).toMatchObject({ by: 'asha' });
    const done = await undo('ben', id, again);
    expect(done.status).toBe(200);
    expect(done.body.result.info).toContain('Asked for by asha, and confirmed by ben');
    expect(await prices()).toEqual(RIGHT);
  });

  it('can only be carried out once if two people confirm at the same moment', async () => {
    tokens.cleo = await addAccount(pool, { name: 'cleo', role: 'admin' });
    const id = await wrongPrice();
    await undo('asha', id, await preview('asha', id));
    const view = await preview('ben', id);
    const both = await Promise.all([undo('ben', id, view), undo('cleo', id, view)]);
    expect(both.filter(({ status }) => status === 200)).toHaveLength(1);
    expect(await prices()).toEqual(RIGHT);
  });

  it('cannot be asked for or confirmed by a viewer', async () => {
    const id = await wrongPrice();
    const view = await preview('vera', id);
    expect((await undo('vera', id, view)).status).toBe(403);
    await undo('asha', id, view);
    expect((await undo('vera', id, view)).status).toBe(403);
    // Nor by going around the server.
    for (const [sql, message] of [
      ["select unwind.request_undo($1, 'f', '[]', '{}', 'vera')", 'may not undo'],
      ["select unwind.request_undo($1, 'f', '[]', '{}', 'nobody')", 'may not undo'],
      [
        "insert into unwind.undo_request (action_id, fingerprint, requested_by) values ($1, 'f', 'x')",
        'permission denied',
      ],
    ] as const) {
      await expect(limited.query(sql, [id])).rejects.toThrow(message);
    }
    const confirms = await findUndoRequest(limited, id);
    for (const actor of ['vera', 'asha', 'ASHA', 'nobody', undefined]) {
      const result = await apply(limited, id, await plan(limited, id), {
        maxRowsWritten: 3,
        ...(confirms && { confirms }),
        ...(actor !== undefined && { actor }),
      });
      expect(result, actor).toMatchObject({ status: 'failed' });
      expect(result, actor).toHaveProperty('reason', expect.stringContaining("can't confirm it"));
      expect(await findUndoRequest(limited, id), actor).toEqual(confirms);
    }
    expect(await prices()).toEqual(WRONG);
  });
});

it('counts rows, and not the values in them', async () => {
  const change = (where: string): Promise<number> =>
    act(
      pool,
      'rahul',
      'Wrong',
      `update products set price = 99, category = 'hats', name = name || '!' where ${where}`,
    );
  const few = await change('id <= 3');
  expect((await undo('asha', few, await preview('asha', few))).status).toBe(200);
  const many = await change('id <= 4');
  const asked = await undo('asha', many, await preview('asha', many));
  expect(asked.status).toBe(202);
  expect(asked.body.result.message).toContain('changes 4 rows');
});

it('is not asked for if the undo is small, or if the server was not told to', async () => {
  const small = await wrongPrice('id <= 3');
  const view = await preview('asha', small);
  expect(view.request).toBeNull();
  expect((await undo('asha', small, view)).status).toBe(200);
  const large = await wrongPrice();
  await server.close();
  server = await createServer(limited, { webRoot: 'packages/web' });
  expect((await undo('asha', large, await preview('asha', large))).status).toBe(200);
});
