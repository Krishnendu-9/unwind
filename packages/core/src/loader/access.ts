import type { PoolClient } from 'pg';

/** What the person who asks may see. Only the web server uses this. */
export interface Access {
  /**
   * Full names of tables, as in the log. An action that changed any other table looks as if it
   * didn't exist, and an undo that involves one is refused. Without this, there is no limit.
   */
  tables?: readonly string[];
}

/** Says nothing about which table it is, because that isn't for the person who asks. */
export class HiddenTablesError extends Error {
  constructor() {
    super(
      "This undo involves tables that your account can't see. Someone who may see all of them has to look at it.",
    );
    this.name = 'HiddenTablesError';
  }
}

/** Refuses to go on with what was found in tables that the person may not see. */
export function assertSeen(found: Iterable<string>, { tables }: Access): void {
  if (tables && [...found].some((table) => !tables.includes(table))) {
    throw new HiddenTablesError();
  }
}

/**
 * SQL for whether someone may see an action. `id` and `tables` are fixed SQL, such as `$2`. What was
 * erased counts too, or else the rest would appear once the hidden part is gone. An action of which
 * nothing is left stays hidden, because nobody can tell any more what it was about.
 */
export function isSeen(id: string, tables: string): string {
  return `(${tables}::text[] is null or (
    (exists (select from unwind.change seen where seen.action_id = ${id})
      or exists (select from unwind.erasure seen where seen.action_id = ${id}))
    and not exists (select from unwind.change seen
      where seen.action_id = ${id} and seen.table_name <> all (${tables}::text[]))
    and not exists (select from unwind.erasure seen
      where seen.action_id = ${id} and seen.table_name <> all (${tables}::text[]))))`;
}

/** Whether there is such an action, as far as this person is concerned. */
export async function exists(
  tx: PoolClient,
  actionId: number,
  { tables }: Access,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `select from unwind.action where action.id = $1 and ${isSeen('action.id', '$2')}`,
    [actionId, tables ?? null],
  );
  return rowCount === 1;
}
