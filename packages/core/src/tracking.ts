import type { Pool, PoolClient } from 'pg';
import { inTransaction } from './transaction.js';

export interface TrackOptions {
  /** Allow TRUNCATE and record it, instead of blocking it. Left unchanged if not given. */
  allowTruncate?: boolean;
}

/**
 * Starts capturing changes to a table. Safe to repeat, and repairs missing triggers.
 * The table name is read like in SQL: `products`, `public.products` or `"Odd Name"`.
 */
export async function track(pool: Pool, table: string, options: TrackOptions = {}): Promise<void> {
  await pool.query('select unwind.track($1::regclass, $2)', [table, options.allowTruncate ?? null]);
}

/** Stops capturing changes to a table. What was already logged is kept. */
export async function untrack(pool: Pool, table: string): Promise<void> {
  // A table that was dropped has nothing left to look up.
  const { rowCount } = await pool.query(
    `delete from unwind.tracked_table t
     where t.table_name = $1 and not exists (select from pg_class where oid = t.table_oid)`,
    [table],
  );
  if (rowCount === 0) {
    await pool.query('select unwind.untrack($1::regclass)', [table]);
  }
}

/**
 * Runs a schema migration on tracked tables in one transaction. Without this, PostgreSQL refuses to
 * drop a column or change its type, because Unwind's triggers name the column.
 */
export async function runMigration<T>(
  pool: Pool,
  tables: readonly string[],
  fn: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  return inTransaction(pool, async (tx) => {
    // Remember each table by oid, because the migration may rename it.
    const oids: number[] = [];
    for (const table of tables) {
      const { rows } = await tx.query<{ oid: number }>(
        'select t.oid, unwind.begin_migration(t.oid) from (select $1::regclass::oid) t (oid)',
        [table],
      );
      for (const { oid } of rows) {
        oids.push(oid);
      }
    }
    const result = await fn(tx);
    await tx.query(
      'select unwind.end_migration(oid) from pg_class where oid = any ($1::oid[]) order by oid',
      [oids],
    );
    return result;
  });
}

export interface SchemaDrift {
  table: string;
  problem: string;
}

/** Lists tracked tables whose definition changed without Unwind being told. */
export async function findSchemaDrift(db: Pool | PoolClient): Promise<SchemaDrift[]> {
  const { rows } = await db.query<SchemaDrift>(
    'select table_name as "table", problem from unwind.schema_drift()',
  );
  return rows;
}
