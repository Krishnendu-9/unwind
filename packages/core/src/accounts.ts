import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { formatTime, type RenderOptions } from './planner/render.js';
import { printable } from './planner/words.js';
import { findTokenProblem } from './token.js';

/** What an account may do on the web page. Each role may also do what the ones before it may. */
export const ROLES = ['viewer', 'operator', 'admin'] as const;

/** `viewer` looks, `operator` also undoes, and `admin` also manages the rules. */
export type Role = (typeof ROLES)[number];

export interface Account {
  name: string;
  role: Role;
}

export interface StoredAccount extends Account {
  createdBy: string | null;
  /** UTC, ISO 8601. */
  at: string;
}

export interface NewAccount extends Account {
  createdBy?: string;
  /** Leave this out to get a random one. */
  token?: string;
}

/**
 * Lets someone use the web page and returns their access token. It can't be shown again, because the
 * database only gets a hash of it. Needs a member of unwind_owner.
 */
export async function addAccount(
  pool: Pool,
  { name, role, createdBy, token = randomBytes(32).toString('base64url') }: NewAccount,
): Promise<string> {
  if (name.trim() !== name || printable(name) !== name || name.length < 1 || name.length > 100) {
    throw new Error('The name needs 1 to 100 characters, without line breaks or spaces around it');
  }
  if (!ROLES.includes(role)) {
    throw new Error(`The role must be ${ROLES.join(', ')}`);
  }
  const problem = findTokenProblem(token);
  if (problem !== undefined) {
    throw new Error(`The access token ${problem}`);
  }
  await pool.query(
    'insert into unwind.account (name, role, token_hash, created_by) values ($1, $2, $3, $4)',
    [name, role, hash(token), createdBy ?? null],
  );
  return token;
}

/** Ends an account at once. Returns false if there was none with this name. */
export async function removeAccount(pool: Pool, name: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    'update unwind.account set removed_at = now() where lower(name) = lower($1) and removed_at is null',
    [name],
  );
  return rowCount === 1;
}

export async function listAccounts(pool: Pool): Promise<StoredAccount[]> {
  const { rows } = await pool.query<StoredAccount>(
    `select name, role, created_by as "createdBy",
            to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at
     from unwind.account where removed_at is null order by lower(name)`,
  );
  return rows;
}

export function renderAccounts(
  accounts: readonly StoredAccount[],
  { timeZone }: RenderOptions = {},
): string {
  const width = accounts.reduce((most, { name }) => Math.max(most, name.length), 0);
  return accounts
    .map(
      ({ name, role, at, createdBy }) =>
        `${printable(name).padEnd(width)}  ${role.padEnd(8)}  added ${formatTime(at, timeZone)}${createdBy === null ? '' : ` by ${printable(createdBy)}`}\n`,
    )
    .join('');
}

/** Whose token this is. The operator may ask this. */
export async function findAccount(pool: Pool, token: string): Promise<Account | undefined> {
  const { rows } = await pool.query<Account>('select name, role from unwind.find_account($1)', [
    hash(token),
  ]);
  return rows[0];
}

export async function hasAccounts(pool: Pool): Promise<boolean> {
  const { rows } = await pool.query<{ found: boolean }>('select unwind.has_accounts() as found');
  return rows[0]?.found ?? false;
}

function hash(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}
