import type { Pool } from 'pg';
import { UntrustedCodeError } from './loader/limits.js';
import type { ForeignCode } from './planner/snapshot.js';
import { inTransaction } from './transaction.js';

export interface PruneResult {
  actions: number;
  changes: number;
}

export interface PruneOptions {
  /** Only counts what would go. */
  dryRun?: boolean;
  /** About how many changes to delete in one transaction. An action always goes as a whole. */
  step?: number;
  /** Hears about each transaction, once it was committed. */
  onStep?: (deleted: PruneResult) => unknown;
}

/**
 * Deletes old actions from the log. They can't be undone afterwards. `olderThan` is a PostgreSQL
 * interval, such as `30 days`.
 *
 * It starts with the oldest and goes in steps, because one long transaction would keep PostgreSQL
 * from cleaning up anywhere in the database. If it is stopped in between, what is left is a complete
 * log of everything since then.
 */
export async function prune(
  pool: Pool,
  olderThan: string,
  { dryRun = false, step = 50_000, onStep }: PruneOptions = {},
): Promise<PruneResult> {
  if (dryRun) {
    return countOld(pool, olderThan);
  }
  const total: PruneResult = { actions: 0, changes: 0 };
  for (let more = true; more;) {
    const { rows } = await pool.query<{ actions: string; changes: string; more: boolean }>(
      'select actions, changes, more from unwind.prune_step($1::interval, $2)',
      [olderThan, step],
    );
    const deleted = { actions: Number(rows[0]?.actions), changes: Number(rows[0]?.changes) };
    total.actions += deleted.actions;
    total.changes += deleted.changes;
    more = rows[0]?.more ?? false;
    await onStep?.(deleted);
  }
  return total;
}

async function countOld(pool: Pool, olderThan: string): Promise<PruneResult> {
  const { rows } = await pool.query<{ actions: string; changes: string }>(
    'select actions, changes from unwind.count_old($1::interval)',
    [olderThan],
  );
  return { actions: Number(rows[0]?.actions), changes: Number(rows[0]?.changes) };
}

export interface ForgetResult {
  /** Log entries that were erased. */
  changes: number;
  /** Actions they belonged to. */
  actions: number;
  /** Stored undo plans that mentioned the row. */
  undoPlans: number;
  /** Whether the row is still in its table. If so, its data is logged again when it changes. */
  stillExists: boolean;
  /** Rows of other tables, still in the log, that pointed at this one. By table. */
  related: Record<string, number>;
}

/**
 * Erases one row's data from the log, for example of a customer who asked for it. The table itself
 * isn't changed. `pk` can be a single value if the primary key is one column. With `dryRun`, it
 * only counts.
 */
export async function forget(
  pool: Pool,
  table: string,
  pk: string | Readonly<Record<string, string | number>>,
  { by, dryRun = false }: { by?: string; dryRun?: boolean } = {},
): Promise<ForgetResult> {
  return tryOut(pool, dryRun, async (query) => {
    // Looking for the row runs the code of its types, and whoever may use this has many rights.
    const code = await query<ForeignCode>(
      `select name, owner, on_read as "onRead"
       from unwind.foreign_code(array[unwind.qualified_name(to_regclass($1))])
       where on_read and not trusted`,
      [table],
    );
    if (code.length > 0) {
      throw new UntrustedCodeError(code);
    }
    const [found] = await query<{ columns: string[] | null }>(
      'select unwind.primary_key(to_regclass($1)) as columns',
      [table],
    );
    const [column, ...others] = found?.columns ?? [];
    let key = pk;
    if (column !== undefined) {
      const columns = [column, ...others];
      key = typeof pk === 'string' && others.length === 0 ? { [column]: pk } : pk;
      // A misspelt column would find nothing, which looks as if there was nothing to erase.
      if (
        typeof key === 'string' ||
        Object.keys(key).sort().join('\n') !== [...columns].sort().join('\n')
      ) {
        throw new Error(`The primary key of ${table} is ${columns.join(', ')}`);
      }
    } else if (typeof key === 'string') {
      throw new Error(
        `There is no table ${table} with a primary key. If it was dropped, name the columns of its key.`,
      );
    }
    const [row] = await query<Record<'changes' | 'actions' | 'undo_plans', string> & ForgetRow>(
      'select * from unwind.forget(coalesce(unwind.qualified_name(to_regclass($1)), $1), $2, $3)',
      [table, JSON.stringify(key), by ?? null],
    );
    return {
      changes: Number(row?.changes),
      actions: Number(row?.actions),
      undoPlans: Number(row?.undo_plans),
      stillExists: row?.still_exists ?? false,
      related: row?.related ?? {},
    };
  });
}

interface ForgetRow {
  still_exists: boolean;
  related: Record<string, number>;
}

export interface ScrubResult {
  /** Log entries that held a value of the column. */
  changes: number;
  /** Stored undo plans that did. */
  undoPlans: number;
}

/**
 * Takes a column's values out of what was logged before a redact rule kept them out. With `dryRun`,
 * it only counts.
 */
export async function scrub(
  pool: Pool,
  table: string,
  column: string,
  { dryRun = false }: { dryRun?: boolean } = {},
): Promise<ScrubResult> {
  return tryOut(pool, dryRun, async (query) => {
    const [row] = await query<{ changes: string; undo_plans: string }>(
      'select * from unwind.scrub(coalesce(unwind.qualified_name(to_regclass($1)), $1), $2)',
      [table, column],
    );
    return { changes: Number(row?.changes), undoPlans: Number(row?.undo_plans) };
  });
}

type Query = <T extends object>(sql: string, values: unknown[]) => Promise<T[]>;

class DryRun<T> extends Error {
  readonly result: T;
  constructor(result: T) {
    super('Only a dry run');
    this.result = result;
  }
}

/** Really does it, so that the numbers are exact, and rolls back if it is only a dry run. */
async function tryOut<T>(
  pool: Pool,
  dryRun: boolean,
  fn: (query: Query) => Promise<T>,
): Promise<T> {
  try {
    return await inTransaction(pool, async (tx) => {
      const result = await fn(async <R extends object>(sql: string, values: unknown[]) => {
        const { rows } = await tx.query<R>(sql, values);
        return rows;
      });
      if (dryRun) {
        throw new DryRun(result);
      }
      return result;
    });
  } catch (error) {
    if (error instanceof DryRun) {
      return error.result as T;
    }
    throw error;
  }
}
