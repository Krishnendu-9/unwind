import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { asLockedOut, LockedOutError, Patience } from '../../packages/core/src/patience.js';
import { waitUntilBlocked, withConnection } from '../support/blocking.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query('create table item (id int primary key); insert into item values (1), (2)');
});

afterAll(async () => {
  await db.drop();
});

const LOCK = 'select from item where id = any ($1) order by id for update';

it('has one time limit for all its waits together', async () => {
  await withConnection(db.pool, (first) =>
    withConnection(db.pool, (second) =>
      withConnection(db.pool, async (undo) => {
        await first.query('begin');
        await first.query(LOCK, [[1]]);
        await second.query('begin');
        await second.query(LOCK, [[2]]);

        await undo.query('begin');
        const start = performance.now();
        // As if reading had taken 700 ms, so it may wait for 700 ms.
        const patience = await Patience.start(undo, {
          began: start - 700,
          deadline: start + 60_000,
          statementTimeoutMs: 60_000,
        });
        const firstWait = patience.lock(LOCK, [[1]]);
        await waitUntilBlocked(db.pool);
        await new Promise((resolve) => setTimeout(resolve, 400));
        await first.query('commit');
        await firstWait;

        // Item 2 stays locked. The time already spent counts.
        await expect(patience.lock(LOCK, [[2]])).rejects.toThrow();
        // PostgreSQL would check anyone who waits for the undo after 1,000 ms.
        expect(performance.now() - start).toBeLessThan(950);
      }),
    ),
  );
});

it('takes free rows without waiting once its time is up', async () => {
  await withConnection(db.pool, async (undo) => {
    await undo.query('begin');
    const patience = await Patience.start(undo, {
      began: performance.now(),
      deadline: performance.now(),
      statementTimeoutMs: 60_000,
    });
    await patience.lock(LOCK, [[1, 2]]);
  });
});

it('reports a row that stays locked as something to try again', async () => {
  await withConnection(db.pool, (other) =>
    withConnection(db.pool, async (undo) => {
      await other.query('begin');
      await other.query(LOCK, [[1]]);
      await undo.query('begin');
      const now = performance.now();
      const patience = await Patience.start(undo, {
        began: now,
        deadline: now + 60_000,
        statementTimeoutMs: 60_000,
      });
      const error: unknown = await patience.lock(LOCK, [[1]]).catch((e: unknown) => e);
      expect(asLockedOut(error)).toBeInstanceOf(LockedOutError);
    }),
  );
});

it('has less time if someone has already waited for a while', async () => {
  await withConnection(db.pool, (other) =>
    withConnection(db.pool, (waiting) =>
      withConnection(db.pool, async (undo) => {
        await other.query('begin');
        await other.query(LOCK, [[1]]);
        const pending = waiting.query(LOCK, [[1]]);
        await waitUntilBlocked(db.pool);
        await new Promise((resolve) => setTimeout(resolve, 500));

        await undo.query('begin');
        const start = performance.now();
        const patience = await Patience.start(undo, {
          began: start - 700,
          deadline: start + 60_000,
          statementTimeoutMs: 60_000,
        });
        await expect(patience.lock(LOCK, [[1]])).rejects.toThrow();
        // PostgreSQL checks the one who waits 1,000 ms after its start, so in 500 ms.
        expect(performance.now() - start).toBeLessThan(450);
        await other.query('commit');
        await pending;
      }),
    ),
  );
});

it('can still wait while it writes after slow reading, unless someone is waiting', async () => {
  const lockTimeout = async (client: pg.PoolClient): Promise<number> => {
    const { rows } = await client.query<{ ms: number }>(
      `select setting::int as ms from pg_settings where name = 'lock_timeout'`,
    );
    return rows[0]?.ms ?? 0;
  };
  await withConnection(db.pool, (waiting) =>
    withConnection(db.pool, async (undo) => {
      await undo.query('begin');
      const now = performance.now();
      const patience = await Patience.start(undo, {
        began: now - 300,
        deadline: now + 60_000,
        statementTimeoutMs: 60_000,
      });
      await patience.lock(LOCK, [[1]]);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await patience.beforeWriting();
      expect(await lockTimeout(undo)).toBeGreaterThanOrEqual(300);

      const pending = waiting.query(LOCK, [[1]]);
      await waitUntilBlocked(db.pool);
      await new Promise((resolve) => setTimeout(resolve, 650));
      await patience.beforeWriting();
      expect(await lockTimeout(undo)).toBeLessThan(150);
      await undo.query('commit');
      await pending;
    }),
  );
});
