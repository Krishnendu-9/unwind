import type { Pool, PoolClient } from 'pg';
import type { Rule } from './planner/snapshot.js';

interface RuleBase {
  table: string;
  column: string;
  createdBy?: string;
}

export type NewRule =
  /** The column only changes by adding or subtracting. Undo reverses the difference. */
  | (RuleBase & { kind: 'counter'; minValue?: string | number })
  /** The column's value was copied from another table when the row was written. */
  | (RuleBase & {
      kind: 'copy';
      sourceTable: string;
      sourceColumn: string;
      /** Column of `table` to column of `sourceTable`. Taken from the foreign key if left out. */
      join?: Record<string, string>;
    })
  /** The column changes by itself, like `updated_at`. It never causes a question. */
  | (RuleBase & { kind: 'ignore' })
  /** The column stands for something outside the database, like an email that was sent. */
  | (RuleBase & { kind: 'external' });

/** Adds a rule that applies straight away. Returns its id. */
export async function addRule(db: Pool | PoolClient, rule: NewRule): Promise<number> {
  const copy = rule.kind === 'copy' ? rule : undefined;
  const { rows } = await db.query<{ id: string }>(
    `select unwind.add_rule($1, $2::regclass, $3, $4::regclass, $5, $6, $7, $8) as id`,
    [
      rule.kind,
      rule.table,
      rule.column,
      copy?.sourceTable ?? null,
      copy?.sourceColumn ?? null,
      copy?.join ? JSON.stringify(copy.join) : null,
      rule.kind === 'counter' ? (rule.minValue ?? null) : null,
      rule.createdBy ?? null,
    ],
  );
  return Number(rows[0]?.id);
}

/** Rules that a person has approved. Suggested and rejected rules never affect a plan. */
export async function listApprovedRules(db: Pool | PoolClient): Promise<Rule[]> {
  const { rows } = await db.query<Rule>(
    `select id::int as id, kind, table_name as "table", column_name as "column",
            source_table as "sourceTable", source_column as "sourceColumn", join_map as "join",
            min_value::text as "minValue"
     from unwind.rule where status = 'approved' order by id`,
  );
  return rows;
}
