import pg from 'pg';
import { printable } from './planner/words.js';

/** SQLSTATE codes for a schema, table, function or column that isn't there. */
const MISSING = ['3F000', '42P01', '42883', '42703'];

const LOCK_NOT_AVAILABLE = '55P03';
const QUERY_CANCELED = '57014';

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
    if (error.code === LOCK_NOT_AVAILABLE) {
      return 'A table is locked by something else, such as a migration. Nothing was changed. Try again in a moment.';
    }
    if (error.code === QUERY_CANCELED) {
      return 'This took too long, so the database stopped it. Nothing was changed.';
    }
    if (error.constraint === 'account_name') {
      return 'There is already an account with this name.';
    }
    if (error.constraint === 'account_sign_in') {
      return 'There is already an account for this person.';
    }
    if (error.constraint === 'account_has_a_way_in') {
      return 'This account has no access token, so nobody could sign in with it any more. Give it one first: unwind user renew';
    }
    if (error.constraint === 'account_admin_sees_all') {
      return 'An admin sees all tables, because the rules are about all of them.';
    }
    if (error.constraint === 'rule_only_once') {
      return 'There is already a rule like this.';
    }
    return printable([error.message, error.hint].filter(Boolean).join('. '));
  }
  return printable(error instanceof Error ? error.message : String(error));
}
