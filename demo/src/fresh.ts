import pg, { type Pool } from 'pg';
import { setUp } from './setup.js';

export interface FreshOptions {
  /** The shop that visitors use. Everything in it is thrown away. */
  database: string;
  /** A shop that nobody has used yet, to make copies of. Created if it isn't there. */
  template: string;
  /** For the visitors' account. */
  token: string;
}

/**
 * Replaces the shop by a new one. `admin` has to be connected to another database of the same
 * server. Whoever uses the shop at this moment loses the connection, and gets a new one next time.
 */
export async function startOver(
  admin: Pool,
  { database, template, token }: FreshOptions,
): Promise<void> {
  const quote = (name: string): string => pg.escapeIdentifier(name);
  if (!(await hasDatabase(admin, template))) {
    // Under another name until it is finished, so that half a shop is never copied.
    const unfinished = `${template}_unfinished`;
    await admin.query(`drop database if exists ${quote(unfinished)} with (force)`);
    await admin.query(`create database ${quote(unfinished)}`);
    const pool = new pg.Pool({ ...admin.options, ...locate(admin, unfinished) });
    try {
      await setUp(pool, token);
    } finally {
      await pool.end();
    }
    await admin.query(`alter database ${quote(unfinished)} rename to ${quote(template)}`);
  }
  await admin.query(`drop database if exists ${quote(database)} with (force)`);
  await admin.query(`create database ${quote(database)} template ${quote(template)}`);
}

export async function hasDatabase(admin: Pool, name: string): Promise<boolean> {
  const { rows } = await admin.query('select from pg_database where datname = $1', [name]);
  return rows.length > 0;
}

/** An address of the server wins over a name given beside it, so the name has to be in there. */
function locate({ options }: Pool, database: string): pg.PoolConfig {
  if (options.connectionString === undefined) {
    return { database };
  }
  const url = new URL(options.connectionString);
  url.pathname = `/${database}`;
  return { connectionString: url.href };
}
