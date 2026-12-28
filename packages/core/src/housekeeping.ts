import type { Pool } from 'pg';
import { inTransaction } from './transaction.js';

export interface PruneResult {
  actions: number;
  changes: number;
}

/**
 * Deletes old actions from the log. They can't be undone afterwards. `olderThan` is a PostgreSQL
 * interval, such as `30 days`. With `dryRun`, it only counts.
 */
export async function prune(
  pool: Pool,
  olderThan: string,
  { dryRun = false }: { dryRun?: boolean } = {},
): Promise<PruneResult> {
  return tryOut(pool, dryRun, async (query) => {
    const [row] = await query<{ actions: string; changes: string }>(
      'select actions, changes from unwind.prune($1::interval)',
      [olderThan],
    );
    return { actions: Number(row?.actions), changes: Number(row?.changes) };
  });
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
