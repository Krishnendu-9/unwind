import type pg from 'pg';

export interface LoggedChange {
  action_id: string;
  table_name: string;
  op: 'I' | 'U' | 'D';
  pk: Record<string, unknown>;
  new_pk: Record<string, unknown> | null;
  old_row: Record<string, unknown> | null;
  new_row: Record<string, unknown> | null;
  changed_cols: string[] | null;
  schema_version: number;
}

export interface LoggedAction {
  id: string;
  label: string | null;
  actor: string | null;
  source: string;
}

export interface LoggedEvent {
  kind: string;
  table_name: string;
  detail: string;
}

/** Reads the log in order. Rows come back only if they were committed. */
export async function readChanges(pool: pg.Pool): Promise<LoggedChange[]> {
  const { rows } = await pool.query<LoggedChange>(
    `select action_id, table_name, op, pk, new_pk, old_row, new_row, changed_cols, schema_version
     from unwind.change order by id`,
  );
  return rows;
}

export async function readActions(pool: pg.Pool): Promise<LoggedAction[]> {
  const { rows } = await pool.query<LoggedAction>(
    'select id, label, actor, source from unwind.action order by id',
  );
  return rows;
}

export async function readTargets(pool: pg.Pool): Promise<string[]> {
  const { rows } = await pool.query<{ target: string }>(
    `select table_name || '.' || column_name as target from unwind.targeted_column
     order by action_id, target`,
  );
  return rows.map((row) => row.target);
}

export async function readEvents(pool: pg.Pool): Promise<LoggedEvent[]> {
  const { rows } = await pool.query<LoggedEvent>(
    'select kind, table_name, detail from unwind.uncovered_event order by id',
  );
  return rows;
}

export async function readVersion(pool: pg.Pool, table: string): Promise<number | undefined> {
  const { rows } = await pool.query<{ schema_version: number }>(
    'select schema_version from unwind.tracked_table where table_name = $1',
    [table],
  );
  return rows[0]?.schema_version;
}

/** Empties the log between tests. Uses the test superuser, which no app role can do. */
export async function clearLog(pool: pg.Pool): Promise<void> {
  await pool.query(
    'truncate unwind.action, unwind.change, unwind.targeted_column, unwind.uncovered_event cascade',
  );
}
