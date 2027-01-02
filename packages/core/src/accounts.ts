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

/** The account that a token belongs to. */
export interface FoundAccount extends Account {
  /** When the token runs out, or null if it never does. UTC, ISO 8601. */
  expiresAt: string | null;
  expired: boolean;
  /** Full names of the only tables it may see. Null if it may see all. */
  tables: string[] | null;
}

export interface StoredAccount extends FoundAccount {
  /** What the company calls this person, if they can sign in with it. */
  signIn: string | null;
  hasToken: boolean;
  createdBy: string | null;
  /** UTC, ISO 8601. */
  at: string;
}

interface AnyNewAccount extends Account {
  createdBy?: string;
  /** The only tables that it may see. All, if left out. Not for an admin. */
  tables?: readonly string[];
}

/** Somebody who signs in with the company's account, and so has no token. */
export interface NewCompanyAccount extends AnyNewAccount {
  /** What the company calls this person, such as an email address. */
  signIn: string;
}

export interface NewAccount extends AnyNewAccount {
  /** Leave this out to get a random one. */
  token?: string;
  /** After how many days the token runs out. Never, if left out. */
  days?: number;
}

const MAX_DAYS = 3_650;

/**
 * Lets someone use the web page and returns their access token. It can't be shown again, because the
 * database only gets a hash of it. Needs a member of unwind_owner.
 */
export async function addAccount(
  pool: Pool,
  { days, token = newToken(), ...account }: NewAccount,
): Promise<string> {
  const problem = findTokenProblem(token);
  if (problem !== undefined) {
    throw new Error(`The access token ${problem}`);
  }
  checkDays(days);
  await insertAccount(pool, account, { tokenHash: hash(token), days: days ?? null, signIn: null });
  return token;
}

/** Lets someone use the web page who signs in with the company's account. */
export async function addCompanyAccount(
  pool: Pool,
  { signIn, ...account }: NewCompanyAccount,
): Promise<void> {
  checkSignIn(signIn);
  await insertAccount(pool, account, { tokenHash: null, days: null, signIn });
}

async function insertAccount(
  pool: Pool,
  { name, role, createdBy, tables }: AnyNewAccount,
  {
    tokenHash,
    days,
    signIn,
  }: { tokenHash: Buffer | null; days: number | null; signIn: string | null },
): Promise<void> {
  if (name.trim() !== name || printable(name) !== name || name.length < 1 || name.length > 100) {
    throw new Error('The name needs 1 to 100 characters, without line breaks or spaces around it');
  }
  if (!ROLES.includes(role)) {
    throw new Error(`The role must be ${ROLES.join(', ')}`);
  }
  const seen = tables ? await fullNames(pool, tables) : null;
  await pool.query(
    `insert into unwind.account (name, role, token_hash, created_by, expires_at, tables, sign_in)
     values ($1, $2, $3, $4, now() + make_interval(days => $5), $6, $7)`,
    [name, role, tokenHash, createdBy ?? null, days, seen, signIn],
  );
}

function checkSignIn(signIn: string): void {
  if (
    signIn.trim() !== signIn ||
    printable(signIn) !== signIn ||
    signIn.length < 1 ||
    signIn.length > 200
  ) {
    throw new Error(
      'What the company calls this person needs 1 to 200 characters, without spaces around it',
    );
  }
}

/**
 * Gives an account a new token and returns it. The old one stops working at once. Returns undefined
 * if there is no account with this name.
 */
export async function renewAccount(
  pool: Pool,
  name: string,
  { days }: { days?: number } = {},
): Promise<string | undefined> {
  checkDays(days);
  const token = newToken();
  const { rowCount } = await pool.query(
    `update unwind.account set token_hash = $2, expires_at = now() + make_interval(days => $3)
     where lower(name) = lower($1) and removed_at is null`,
    [name, hash(token), days ?? null],
  );
  return rowCount === 1 ? token : undefined;
}

export interface AccountChange {
  /** The only tables it may see from now on. Null means all. */
  tables?: readonly string[] | null;
  /** What the company calls this person. Null means that they need a token. */
  signIn?: string | null;
}

/**
 * Changes an account, and leaves alone what isn't given. It counts from the next request, and the
 * token stays the same. Returns false if there is no account with this name.
 */
export async function changeAccount(
  pool: Pool,
  name: string,
  { tables, signIn }: AccountChange,
): Promise<boolean> {
  if (signIn != null) {
    checkSignIn(signIn);
  }
  const { rowCount } = await pool.query(
    `update unwind.account
     set tables = case when $2 then $3::text[] else tables end,
         sign_in = case when $4 then $5 else sign_in end
     where lower(name) = lower($1) and removed_at is null`,
    [
      name,
      tables !== undefined,
      tables ? await fullNames(pool, tables) : null,
      signIn !== undefined,
      signIn ?? null,
    ],
  );
  return rowCount === 1;
}

/** The names that the log uses. A misspelt one would only be noticed when somebody sees nothing. */
async function fullNames(pool: Pool, tables: readonly string[]): Promise<string[]> {
  if (tables.length === 0) {
    throw new Error('Name at least one table that the account may see');
  }
  const { rows } = await pool.query<{ given: string; name: string; known: boolean }>(
    `select given, name, exists (select from unwind.tracked_table t where t.table_name = name)
       or exists (select from unwind.change c where c.table_name = name) as known
     from (select given, coalesce(unwind.qualified_name(to_regclass(given)), given) as name
           from unnest($1::text[]) given) named`,
    [tables],
  );
  const unknown = rows.find(({ known }) => !known);
  if (unknown) {
    throw new Error(`Unwind doesn't track a table ${unknown.given}`);
  }
  return [...new Set(rows.map(({ name }) => name))].sort();
}

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

function checkDays(days: number | undefined): void {
  if (days !== undefined && !(Number.isInteger(days) && days >= 1 && days <= MAX_DAYS)) {
    throw new Error(`The number of days must be between 1 and ${MAX_DAYS}`);
  }
}

const UTC = (column: string): string =>
  `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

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
            ${UTC('created_at')} as at, ${UTC('expires_at')} as "expiresAt",
            coalesce(expires_at <= now(), false) as expired, tables,
            sign_in as "signIn", token_hash is not null as "hasToken"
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
    .map(({ name, role, at, createdBy, expiresAt, expired, tables, signIn, hasToken }) =>
      [
        printable(name).padEnd(width),
        `  ${role.padEnd(8)}  added ${formatTime(at, timeZone)}`,
        createdBy === null ? '' : ` by ${printable(createdBy)}`,
        signIn === null ? '' : `, signs in as ${printable(signIn)}`,
        !hasToken
          ? ''
          : expiresAt === null
            ? ', never runs out'
            : `, ${expired ? 'ran out' : 'runs out'} ${formatTime(expiresAt, timeZone)}`,
        tables === null ? '' : `, only sees ${printable(tables.join(', '))}`,
        '\n',
      ].join(''),
    )
    .join('');
}

/** Whose token this is, even if it has run out. The operator may ask this. */
export async function findAccount(pool: Pool, token: string): Promise<FoundAccount | undefined> {
  const { rows } = await pool.query<FoundAccount>(
    `select name, role, ${UTC('expires_at')} as "expiresAt", expired, tables
     from unwind.find_account($1)`,
    [hash(token)],
  );
  return rows[0];
}

/** Whose account it is, by what the company calls them. The operator may ask this. */
export async function findCompanyAccount(
  pool: Pool,
  signIn: string,
): Promise<FoundAccount | undefined> {
  const { rows } = await pool.query<FoundAccount>(
    `select name, role, tables, null as "expiresAt", false as expired
     from unwind.find_company_account($1)`,
    [signIn],
  );
  return rows[0];
}

export async function hasAccounts(pool: Pool): Promise<boolean> {
  const { rows } = await pool.query<{ found: boolean }>('select unwind.has_accounts() as found');
  return rows[0]?.found ?? false;
}

function hash(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}
