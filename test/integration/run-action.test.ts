import { runAction } from '@unwind/core';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearLog, readActions, readChanges } from '../support/log.js';
import { createShop, type Shop } from '../support/shop.js';

describe('runAction', () => {
  let shop: Shop;
  /** A single connection, so that anything left behind would reach the next transaction. */
  let single: pg.Pool;

  beforeAll(async () => {
    shop = await createShop();
    await shop.pool.query("insert into products values (1, 'Red shoe', '', 10, 100)");
    const { connectionString } = shop.appPool.options;
    single = new pg.Pool({ connectionString, max: 1 });
  });

  afterAll(async () => {
    await single.end();
    await shop.drop();
  });

  beforeEach(async () => {
    await clearLog(shop.pool);
  });

  const details = { label: 'Change price', actor: 'rahul' };

  it('labels the action, and puts several statements under one action', async () => {
    const result = await runAction(single, details, async (tx) => {
      await tx.query('update products set price = $1 where id = $2', [5, 1]);
      await tx.query("insert into customers values (10, 'new@example.test')");
      await tx.query('update products set stock = stock - 1 where id = 1');
      return 'done';
    });
    expect(result).toBe('done');
    const actions = await readActions(shop.pool);
    expect(actions).toMatchObject([{ label: 'Change price', actor: 'rahul', source: 'app' }]);
    const changes = await readChanges(shop.pool);
    expect(changes.map((change) => change.action_id)).toEqual(Array(3).fill(actions[0]?.id));
  });

  it('writes down the database user, whatever name the app gives', async () => {
    await runAction(shop.appPool, { label: 'x', actor: 'priya' }, (tx) =>
      tx.query('set local role none; update products set price = 9'),
    );
    const { rows } = await shop.pool.query(
      `select actor, db_user from unwind.action order by id desc limit 1`,
    );
    const { username } = new URL(shop.appUrl);
    expect(rows).toEqual([{ actor: 'priya', db_user: username }]);
  });

  it('does not leak the label into the next transaction on the same connection', async () => {
    await runAction(single, details, (tx) => tx.query('update products set price = 6'));
    await single.query('update products set price = 7');
    expect((await readActions(shop.pool))[1]).toMatchObject({
      label: null,
      actor: null,
      source: 'unknown',
    });
  });

  it('accepts a missing actor', async () => {
    await runAction(single, { label: 'Nightly job' }, (tx) =>
      tx.query('update products set price = 8'),
    );
    expect(await readActions(shop.pool)).toMatchObject([
      { label: 'Nightly job', actor: null, source: 'app' },
    ]);
  });

  it('rolls back, rethrows the error, and leaves the connection usable', async () => {
    await expect(
      runAction(single, details, async (tx) => {
        await tx.query('update products set price = 1000');
        throw new Error('changed my mind');
      }),
    ).rejects.toThrow('changed my mind');
    expect(await readActions(shop.pool)).toEqual([]);
    await expect(single.query('select 1')).resolves.toBeDefined();
  });

  it('throws when the callback hid a failed statement, because nothing was saved', async () => {
    await expect(
      runAction(single, details, async (tx) => {
        await tx.query('update products set price = 1000');
        await tx.query('select 1 / 0').catch(() => undefined);
      }),
    ).rejects.toThrow('rolled back');
    expect(await readChanges(shop.pool)).toEqual([]);
  });
});
