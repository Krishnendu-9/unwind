import { readdir, readFile } from 'node:fs/promises';
import pg, { type Pool, type PoolClient } from 'pg';
import { readServerVersion } from './server-version.js';
import { inTransaction } from './transaction.js';

/** Works from both src/ and dist/, because sql/ sits next to them. */
const SQL_DIR = new URL('../sql/', import.meta.url);

const INSUFFICIENT_PRIVILEGE = '42501';

/** A database that needs longer than this for a small question isn't ready. */
const READY_TIMEOUT_MS = 3_000;

export interface InstallResult {
  /** Migration files applied by this call. Empty if everything was already in place. */
  applied: string[];
  /**
   * How changes to tracked tables are noticed: straight away by an event trigger, or, where the
   * server doesn't allow those, by comparing table layouts when they matter.
   */
  schemaChangeDetection: 'event-trigger' | 'layout-comparison';
}

/** Creates or upgrades the `unwind` schema and roles. Safe to run again. */
export async function install(pool: Pool): Promise<InstallResult> {
  return inTransaction(pool, async (tx) => {
    await readServerVersion(tx);
    // Two installs at once take turns.
    await tx.query("select pg_advisory_xact_lock(hashtext('unwind.install'))");
    await tx.query(await readSql('roles.sql'));

    await tx.query('set local role unwind_owner');
    const applied = await applyMigrations(tx);
    await tx.query('reset role');

    await tryEventTriggers(tx);
    return { applied, schemaChangeDetection: await detectionMethod(tx) };
  });
}

function readSql(path: string): Promise<string> {
  return readFile(new URL(path, SQL_DIR), 'utf8');
}

/** Whether this database lacks migrations that this version of Unwind has. */
export async function findPendingMigrations(tx: PoolClient): Promise<'none' | 'some' | 'all'> {
  const { rows } = await tx.query<{ installed: boolean }>(
    "select to_regclass('unwind.migration') is not null as installed",
  );
  if (!rows[0]?.installed) {
    return 'all';
  }
  return (await listMissingMigrations(tx)).length > 0 ? 'some' : 'none';
}

/** Throws if the database can't be reached, or lacks something that this version of Unwind needs. */
export async function checkReady(pool: Pool): Promise<void> {
  const missing = await inTransaction(
    pool,
    findPendingMigrations,
    'isolation level repeatable read read only',
    { statementTimeoutMs: READY_TIMEOUT_MS },
  );
  if (missing !== 'none') {
    throw new Error(
      'Unwind is not installed in this database, or not up to date. Run: unwind init',
    );
  }
}

async function listMissingMigrations(tx: PoolClient): Promise<string[]> {
  const { rows } = await tx.query<{ name: string }>('select name from unwind.migration');
  const done = new Set(rows.map((row) => row.name));
  const files = await readdir(new URL('migrations/', SQL_DIR));
  return files.filter((name) => name.endsWith('.sql') && !done.has(name)).sort();
}

async function applyMigrations(tx: PoolClient): Promise<string[]> {
  await tx.query(
    `create table if not exists unwind.migration (
       name text primary key,
       applied_at timestamptz not null default now()
     )`,
  );
  const missing = await listMissingMigrations(tx);
  for (const name of missing) {
    await tx.query(await readSql(`migrations/${name}`));
    await tx.query('insert into unwind.migration (name) values ($1)', [name]);
  }
  return missing;
}

async function tryEventTriggers(tx: PoolClient): Promise<void> {
  await tx.query('savepoint event_triggers');
  try {
    await tx.query(await readSql('event_triggers.sql'));
  } catch (error) {
    if (!(error instanceof pg.DatabaseError) || error.code !== INSUFFICIENT_PRIVILEGE) {
      throw error;
    }
    await tx.query('rollback to savepoint event_triggers');
  }
}

export async function detectionMethod(
  tx: PoolClient,
): Promise<InstallResult['schemaChangeDetection']> {
  const { rowCount } = await tx.query(
    "select from pg_event_trigger where evtname = 'unwind_on_alter' and evtenabled <> 'D'",
  );
  return rowCount === 1 ? 'event-trigger' : 'layout-comparison';
}
