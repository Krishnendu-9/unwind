import type pg from 'pg';

/** Waits until this many connections to the database are waiting for a lock. */
export async function waitUntilBlocked(pool: pg.Pool, connections = 1): Promise<void> {
  const deadline = Date.now() + 10_000;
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
