import type { Pool, PoolClient } from 'pg';

/** Code of the app that an undo could run, and that belongs to someone with fewer rights. */
export interface AppCode {
  /** Such as `function public.touch()` or `trigger touch on public.products`. */
  name: string;
  owner: string;
  source: string;
  /** Identifies exactly this version of the code. */
  definition: string;
  trusted: boolean;
}

/** Lists such code for all tracked tables. What belongs to a member of unwind_owner isn't listed. */
export async function listAppCode(tx: Pool | PoolClient): Promise<AppCode[]> {
  const { rows } = await tx.query<AppCode>(
    `select name, owner, source, definition, trusted
     from unwind.foreign_code(array(select table_name from unwind.tracked_table))
     order by trusted, name`,
  );
  return rows;
}

/**
 * Allows undos to run this code. The approval ends as soon as the code or its owner changes. Needs a
 * member of unwind_owner.
 */
export async function trustCode(
  pool: Pool,
  { name, definition }: Pick<AppCode, 'name' | 'definition'>,
  { by }: { by?: string } = {},
): Promise<void> {
  await pool.query('select unwind.trust_code($1, $2, $3)', [name, definition, by ?? null]);
}

/** Takes an approval back. Returns false if there was none. */
export async function distrustCode(pool: Pool, name: string): Promise<boolean> {
  const { rows } = await pool.query<{ found: boolean }>(
    'select unwind.distrust_code($1) as found',
    [name],
  );
  return rows[0]?.found ?? false;
}
