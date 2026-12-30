import type pg from 'pg';

/** Waits until this many connections to the database are waiting for a lock. */
export async function waitUntilBlocked(pool: pg.Pool, connections = 1): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const { rowCount } = await pool.query(
      `select from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if ((rowCount ?? 0) >= connections) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Expected ${connections} connections to wait for a lock, not ${rowCount ?? 0}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Waits until someone has locked this product. */
export async function waitUntilLocked(pool: pg.Pool, product: number): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const { rowCount } = await pool.query(
      'select from products where id = $1 for no key update skip locked',
      [product],
    );
    if (rowCount === 0) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`Expected product ${product} to be locked`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Stops every undo right after it has locked its rows, for as long as `during` runs. By then its
 * transaction has a number, and while it only reads it has none.
 */
export async function whileUndoHoldsRows<T>(pool: pg.Pool, during: () => Promise<T>): Promise<T> {
  await pool.query(`create or replace function unwind.sees_all_rows(p_oid oid) returns boolean
    language plpgsql as $$ begin
      while pg_current_xact_id_if_assigned() is not null
        and not pg_try_advisory_xact_lock_shared(43) loop perform pg_sleep(0.01); end loop;
      return true;
    end $$`);
  return withConnection(pool, async (holder) => {
    await holder.query('begin');
    await holder.query('select pg_advisory_xact_lock(43)');
    return during();
  });
}

/** Runs `fn` on a connection of its own, and rolls back whatever it leaves open. */
export async function withConnection<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    await client.query('rollback');
    client.release();
  }
}
