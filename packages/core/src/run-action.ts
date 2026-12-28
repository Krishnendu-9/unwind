import type { Pool, PoolClient } from 'pg';
import { inTransaction } from './transaction.js';

export interface ActionDetails {
  /** What is being done, in plain words, such as "Change price of 400 products". */
  label: string;
  /** Who is doing it. */
  actor?: string;
}

/** Runs `fn` in one transaction and logs everything it changes as a single, labelled action. */
export async function runAction<T>(
  pool: Pool,
  { label, actor }: ActionDetails,
  fn: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  return inTransaction(pool, async (tx) => {
    // The last argument makes each setting end with the transaction.
    await tx.query(
      `select set_config('unwind.label', $1, true),
              set_config('unwind.actor', $2, true),
              set_config('unwind.source', 'app', true)`,
      [label, actor ?? ''],
    );
    return fn(tx);
  });
}
