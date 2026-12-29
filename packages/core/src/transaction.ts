import type { Pool, PoolClient } from 'pg';

/**
 * Reading waits for a table only while something like a migration changes it. If that takes long, it
 * is better to say so than to keep a connection busy.
 */
const READ_LOCK_TIMEOUT = '5s';

/**
 * Runs `fn` in one transaction on one connection. Commits if it succeeds, and otherwise rolls back
 * and rethrows.
 */
export async function inTransaction<T>(
  pool: Pool,
  fn: (tx: PoolClient) => Promise<T>,
  mode: '' | 'isolation level read committed' | 'isolation level repeatable read read only' = '',
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query(`begin ${mode}`);
    if (mode.endsWith('read only')) {
      await client.query("select set_config('lock_timeout', $1, true)", [READ_LOCK_TIMEOUT]);
    }
    const result = await fn(client);
    // If a statement failed and the caller hid the error, PostgreSQL answers COMMIT with ROLLBACK
    // and reports no error. Nothing was saved, so that must not look like success.
    const { command } = await client.query('commit');
    if (command !== 'COMMIT') {
      throw new Error('The transaction was rolled back because a statement in it had failed');
    }
    return result;
  } catch (error) {
    try {
      await client.query('rollback');
    } catch (rollbackError) {
      broken = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
    }
    throw error;
  } finally {
    // A connection that couldn't roll back is thrown away, not returned to the pool.
    client.release(broken);
  }
}
