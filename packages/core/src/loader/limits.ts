import type { ForeignCode, TableFacts } from '../planner/snapshot.js';
import { describeForeignCode } from '../planner/words.js';
import type { TimeLimits } from '../transaction.js';
import type { Access } from './access.js';

export class ActionNotFoundError extends Error {
  constructor(actionId: number) {
    super(`There is no action ${actionId}`);
    this.name = 'ActionNotFoundError';
  }
}

/** With row-level security, a row that is hidden from the user looks like a deleted one. */
export class HiddenRowsError extends Error {
  constructor(table: string) {
    super(
      `Row-level security on ${table} can hide rows from this database user, and Unwind can't tell a hidden row from a deleted one. Give the user a policy with using (true) for reading and updating, or BYPASSRLS`,
    );
    this.name = 'HiddenRowsError';
  }
}

/** Thrown instead of running code that belongs to someone who would gain our rights by it. */
export class UntrustedCodeError extends Error {
  constructor(code: readonly ForeignCode[]) {
    super(describeForeignCode(code));
    this.name = 'UntrustedCodeError';
  }
}

/** What a program that works for several people at once can afford for one of them. */
export interface ReadLimits extends TimeLimits, Access {
  /**
   * The most rows to read of each kind: rows the action changed, later changes to them, and copies.
   * All of them have to fit into memory.
   */
  maxRows?: number;
}

/** Thrown before more rows are read than `maxRows` allows. */
export class TooManyRowsError extends Error {
  constructor(actionId: number, maxRows: number) {
    super(
      `Action ${actionId} involves more than ${maxRows} rows, which is too many to handle here. The command line has no limit: unwind plan ${actionId}`,
    );
    this.name = 'TooManyRowsError';
  }
}

/** Refuses to read a table if that alone would run someone else's code. */
export function assertReadable({ name, hidesRows, foreignCode }: TableFacts): void {
  if (hidesRows) {
    throw new HiddenRowsError(name);
  }
  const runs = foreignCode.filter(({ onRead }) => onRead);
  if (runs.length > 0) {
    throw new UntrustedCodeError(runs);
  }
}

/** One more than allowed, to notice that there are too many. Null means all. */
export function rowsToRead({ maxRows = Infinity }: ReadLimits): number | null {
  return maxRows === Infinity ? null : maxRows + 1;
}

export function assertNotTooMany(
  rows: readonly unknown[],
  actionId: number,
  { maxRows = Infinity }: ReadLimits,
): void {
  if (rows.length > maxRows) {
    throw new TooManyRowsError(actionId, maxRows);
  }
}
