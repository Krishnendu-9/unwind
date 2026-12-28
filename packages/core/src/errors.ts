import pg from 'pg';
import { printable } from './planner/words.js';

/** SQLSTATE codes for a schema, table or function that isn't there. */
const MISSING = ['3F000', '42P01', '42883'];

/** Says in one line what went wrong. Never includes the connection string. */
export function describeError(error: unknown): string {
  if (error instanceof AggregateError) {
    // Node tries every address of a host, and puts the reasons inside an error without a message.
    const reasons = error.errors.map((inner) => describeError(inner));
    return [...new Set(reasons)].join('; ');
  }
  if (error instanceof pg.DatabaseError) {
    if (MISSING.includes(error.code ?? '') && error.message.includes('unwind')) {
      return 'Unwind is not installed in this database, or not up to date. Run: unwind init';
    }
    if (error.constraint === 'rule_only_once') {
      return 'There is already a rule like this.';
    }
    return printable([error.message, error.hint].filter(Boolean).join('. '));
  }
  return printable(error instanceof Error ? error.message : String(error));
}
