import type { Pool, PoolClient } from 'pg';

/**
 * Reading waits for a table only while something like a migration changes it. If that takes long, it
 * is better to say so than to keep a connection busy.
 */
const READ_LOCK_TIMEOUT = '5s';

/** When to give up. These only count for reading. What changes something is always finished. */
export interface TimeLimits {
  /** Ends the connection to the database at once, and with it what the database is working on. */
  signal?: AbortSignal;
  /** How long any one statement may take. */
  statementTimeoutMs?: number;
}

/**
 * Runs `fn` in one transaction on one connection. Commits if it succeeds, and otherwise rolls back
 * and rethrows.
 */
export async function inTransaction<T>(
  pool: Pool,
  fn: (tx: PoolClient) => Promise<T>,
  mode: '' | 'isolation level read committed' | 'isolation level repeatable read read only' = '',
  { signal, statementTimeoutMs }: TimeLimits = {},
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  let stop: (() => void) | undefined;
  // The pool only listens while it has the connection. If the database ends it now, the statement
  // that runs fails too, so this adds nothing. Without it, Node would end the whole program.
  const ignore = (): undefined => undefined;
  client.on('error', ignore);
  try {
    await client.query(`begin ${mode}`);
    if (mode.endsWith('read only')) {
      const { rows } = await client.query<{ pid: number }>(
        `select pg_backend_pid() as pid, set_config('lock_timeout', $1, true),
                set_config('statement_timeout', coalesce($2, current_setting('statement_timeout')), true)`,
        [READ_LOCK_TIMEOUT, statementTimeoutMs === undefined ? null : String(statementTimeoutMs)],
      );
      stop = () => {
        // Closing our end isn't enough, because PostgreSQL only notices that when it has an answer.
        // Cancelling isn't either, because it does nothing between two statements.
        pool.query('select pg_terminate_backend($1)', [rows[0]?.pid]).catch(ignore);
      };
      signal?.throwIfAborted();
      signal?.addEventListener('abort', stop, { once: true });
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
    // Why it was stopped says more than that the connection is gone.
    signal?.throwIfAborted();
    throw error;
  } finally {
    if (stop) {
      signal?.removeEventListener('abort', stop);
    }
    // A connection that couldn't roll back, or is being ended, isn't returned to the pool.
    client.release(broken ?? signal?.aborted);
    client.off('error', ignore);
  }
}
