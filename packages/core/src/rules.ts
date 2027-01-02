import type { Pool, PoolClient } from 'pg';
import { loadTableFacts } from './catalog.js';
import { toText } from './planner/render.js';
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
      /** Columns of `table` whose foreign key to use, if there are several. */
      via?: string[];
    })
  /** The column changes by itself, like `updated_at`. It never causes a question. */
  | (RuleBase & { kind: 'ignore' })
  /** The column stands for something outside the database, like an email that was sent. */
  | (RuleBase & { kind: 'external' })
  /** The column's values are kept out of the log, like a password's. An undo can't restore them. */
  | (RuleBase & { kind: 'redact' });

/** PostgreSQL takes `0` or `-` for the internal number of a table. Nobody who types that means it. */
function asName(table: string): string {
  return /^(\d+|-)$/.test(table) ? `"${table}"` : table;
}

/** Adds a rule that applies straight away. Returns its id. */
export async function addRule(db: Pool | PoolClient, rule: NewRule): Promise<number> {
  const copy = rule.kind === 'copy' ? rule : undefined;
  const join = copy?.join ?? (copy?.via && (await joinThrough(db, copy.via, copy)));
  const { rows } = await db.query<{ id: string }>(
    `select unwind.add_rule($1, $2::regclass, $3, $4::regclass, $5, $6, $7, $8) as id`,
    [
      rule.kind,
      asName(rule.table),
      rule.column,
      copy ? asName(copy.sourceTable) : null,
      copy?.sourceColumn ?? null,
      join ? JSON.stringify(join) : null,
      rule.kind === 'counter' ? (rule.minValue ?? null) : null,
      rule.createdBy ?? null,
    ],
  );
  return Number(rows[0]?.id);
}

/** Finds which columns of the source table the foreign key on these columns points to. */
async function joinThrough(
  db: Pool | PoolClient,
  via: readonly string[],
  { table, sourceTable }: { table: string; sourceTable: string },
): Promise<Record<string, string>> {
  const { rows } = await db.query<{ child: string | null; parent: string | null }>(
    'select unwind.qualified_name($1::regclass) as child, unwind.qualified_name($2::regclass) as parent',
    [asName(table), asName(sourceTable)],
  );
  const { child, parent } = rows[0] ?? {};
  const facts = child ? (await loadTableFacts(db, [child]))[child] : undefined;
  const wanted = [...via].sort().join('\n');
  const key = facts?.foreignKeys.find(
    (candidate) =>
      candidate.parent === parent && [...candidate.columns].sort().join('\n') === wanted,
  );
  if (!key) {
    throw new Error(
      `There is no foreign key from ${via.join(', ')} of ${table} to ${sourceTable}. Name the columns on both sides.`,
    );
  }
  return Object.fromEntries(
    key.columns.map((column, n) => [column, key.parentColumns[n] ?? column]),
  );
}

export interface StoredRule extends Rule {
  status: 'suggested' | 'approved' | 'rejected';
  origin: 'human' | 'ai';
  /** Why it was suggested. */
  note: string | null;
  createdBy: string | null;
  approvedBy: string | null;
}

const RULE_COLUMNS = `id::int as id, kind, table_name as "table", column_name as "column",
  source_table as "sourceTable", source_column as "sourceColumn", join_map as "join",
  min_value::text as "minValue"`;

export async function listRules(db: Pool | PoolClient): Promise<StoredRule[]> {
  const { rows } = await db.query<StoredRule>(
    `select ${RULE_COLUMNS}, status, origin, note, created_by as "createdBy",
            approved_by as "approvedBy"
     from unwind.rule order by id`,
  );
  return rows;
}

/** Writes rules as text, one line for each. */
export function renderRules(rules: readonly StoredRule[]): string {
  if (rules.length === 0) {
    return 'There are no rules.\n';
  }
  return toText(
    rules.map((rule) => {
      const { kind, table, column, sourceTable, sourceColumn, join, minValue, note } = rule;
      const pairs = Object.entries(join ?? {}).map(([child, parent]) => `${child}=${parent}`);
      return [
        `${rule.id}  ${rule.status}  ${kind} ${table}.${column}`,
        sourceTable === null ? '' : `=${sourceTable}.${sourceColumn ?? ''}`,
        pairs.length > 0 ? ` via ${pairs.join(',')}` : '',
        minValue === null ? '' : `, at least ${minValue}`,
        rule.origin === 'ai' ? ', suggested by AI' : '',
        note === null ? '' : ` (${note})`,
      ].join('');
    }),
  );
}

/** Puts a suggested or rejected rule to use, after the same checks as a new one. */
export async function approveRule(
  db: Pool | PoolClient,
  id: number,
  { by }: { by?: string } = {},
): Promise<void> {
  await db.query("select unwind.decide_rule($1, 'approved', $2)", [id, by ?? null]);
}

/** Turns a suggestion down, or stops using an approved rule. */
export async function rejectRule(db: Pool | PoolClient, id: number): Promise<void> {
  await db.query("select unwind.decide_rule($1, 'rejected')", [id]);
}

/** Rules that a person has approved. Suggested and rejected rules never affect a plan. */
export async function listApprovedRules(db: Pool | PoolClient): Promise<Rule[]> {
  const { rows } = await db.query<Rule>(
    `select ${RULE_COLUMNS} from unwind.rule where status = 'approved' order by id`,
  );
  return rows;
}
