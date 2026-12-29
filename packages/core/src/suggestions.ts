import pg, { type Pool, type PoolClient } from 'pg';
import { loadTableFacts } from './catalog.js';
import { describeError } from './errors.js';
import type { TableFacts } from './planner/snapshot.js';
import { printable } from './planner/words.js';
import { listRules, type StoredRule } from './rules.js';
import { inTransaction } from './transaction.js';

// Rules that something other than a person suggests. This file doesn't know who: it describes the
// tables, checks the answer and stores it. What it stores does nothing until a person approves it.

export interface SuggestedCopy {
  table: string;
  column: string;
  sourceTable: string;
  sourceColumn: string;
  /** The column of `table` that says which row the value came from. */
  through: string;
  reason: string;
}

export interface SuggestedCounter {
  table: string;
  column: string;
  reason: string;
}

export interface SuggestedLinks {
  copies: readonly SuggestedCopy[];
  counters: readonly SuggestedCounter[];
}

/** A tracked table, as it is described to whoever makes suggestions. */
export interface DescribedTable {
  name: string;
  /** Names, types and keys. No data, no default values and no formulas, which can hold values. */
  sql: string;
  /** Column to type. */
  types: Readonly<Record<string, string>>;
  facts: TableFacts;
}

export interface SuggestionResult {
  added: StoredRule[];
  /** How many were left out because there is a rule already, or a person turned them down. */
  known: number;
  /** Suggestions that don't fit the tables. */
  unusable: { suggestion: string; problem: string }[];
}

/** RAISE EXCEPTION, which the checks for rules use. */
const RAISED = 'P0001';
const LONGEST_REASON = 200;

/** Describes tracked tables, all of them if none are named. */
export async function describeTables(
  db: Pool | PoolClient,
  only: readonly string[] = [],
): Promise<DescribedTable[]> {
  await requireSuggester(db);
  const { rows: named } = await db.query<{ name: string }>(
    `select unwind.qualified_name(name::regclass) as name
     from unnest($1::text[]) with ordinality wanted (name, n) order by n`,
    [only],
  );
  const { rows } = await db.query<{ name: string; columns: Column[] }>(
    `select t.table_name as name, (
       select jsonb_agg(jsonb_build_object(
         'name', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
         'required', a.attnotnull) order by a.attnum)
       from pg_attribute a
       where a.attrelid = t.table_oid and a.attnum > 0 and not a.attisdropped
     ) as columns
     from unwind.tracked_table t
     where to_regclass(t.table_name) = t.table_oid
     order by t.table_name`,
  );
  const tracked = new Map(rows.map(({ name, columns }) => [name, columns]));
  const names = only.length > 0 ? named.map(({ name }) => name) : [...tracked.keys()];
  const facts = await loadTableFacts(db, names);
  return [...new Set(names)].map((name) => {
    const columns = tracked.get(name);
    const known = facts[name];
    if (!columns || !known) {
      throw new Error(`${name} is not tracked`);
    }
    return {
      name,
      sql: toSql(known, columns),
      types: Object.fromEntries(columns.map((column) => [column.name, column.type])),
      facts: known,
    };
  });
}

/** Says so before anything is sent if the suggestions couldn't be stored afterwards. */
async function requireSuggester(db: Pool | PoolClient): Promise<void> {
  const { rows } = await db.query<{ may: boolean }>(
    `select has_schema_privilege('unwind', 'usage') and pg_has_role('unwind_ai', 'set') as may`,
  );
  if (!rows[0]?.may) {
    throw new Error(
      'permission denied: this database user may not store suggestions. It needs the role unwind_operator. If it has that, run unwind init again as an administrator',
    );
  }
}

interface Column {
  name: string;
  type: string;
  required: boolean;
}

/** Written like the schemas that the model was tested with, so that the test says something. */
function toSql({ name, pk, uniques, foreignKeys, columns }: TableFacts, own: Column[]): string {
  const generated = new Set(columns.filter((column) => column.generated).map(({ name }) => name));
  const points = (parent: string, parentColumns: readonly string[]): string =>
    `references ${short(parent)} (${list(parentColumns)})`;
  const isKey = (column: string): boolean => pk.length === 1 && pk[0] === column;

  const lines = own.map(({ name, type, required }) =>
    [
      quote(name),
      shortType(type),
      isKey(name) ? 'primary key' : required ? 'not null' : '',
      generated.has(name) ? 'generated always as (...) stored' : '',
      uniques.some(({ columns: [first, ...rest] }) => first === name && rest.length === 0)
        ? 'unique'
        : '',
      ...foreignKeys
        .filter(({ columns: [first, ...rest] }) => first === name && rest.length === 0)
        .map(({ parent, parentColumns }) => points(parent, parentColumns)),
    ]
      .filter(Boolean)
      .join(' '),
  );
  if (pk.length > 1) {
    lines.push(`primary key (${list(pk)})`);
  }
  for (const { columns } of uniques.filter((unique) => unique.columns.length > 1)) {
    lines.push(`unique (${list(columns)})`);
  }
  for (const key of foreignKeys.filter(({ columns }) => columns.length > 1)) {
    lines.push(`foreign key (${list(key.columns)}) ${points(key.parent, key.parentColumns)}`);
  }
  return `create table ${short(name)} (\n${lines.map((line) => `  ${line}`).join(',\n')}\n);\n`;
}

/** Quotes a name only if it needs it, because the result is for reading and not for running. */
function quote(name: string): string {
  return /^[a-z_][a-z0-9_$]*$/.test(name) ? name : pg.escapeIdentifier(name);
}

function list(names: readonly string[]): string {
  return names.map(quote).join(', ');
}

function short(table: string): string {
  return table.replace(/^public\./, '');
}

function shortType(type: string): string {
  return type
    .replace(/^integer/, 'int')
    .replace(/^timestamp with time zone/, 'timestamptz')
    .replace(/,(?=\d)/, ', ');
}

interface Suggestion {
  kind: 'copy' | 'counter';
  table: string;
  column: string;
  sourceTable: string | null;
  sourceColumn: string | null;
  join: Record<string, string> | null;
  note: string;
}

/** A suggestion that doesn't fit the tables. */
class Unusable extends Error {}

/**
 * Stores suggestions about the described tables. They stay unused until a person approves them. The
 * database makes sure of that too, because they are written as a role that can do nothing else.
 */
export async function saveSuggestions(
  pool: Pool,
  tables: readonly DescribedTable[],
  { copies, counters }: SuggestedLinks,
  { by }: { by: string },
): Promise<SuggestionResult> {
  const existing = await listRules(pool);
  const seen = new Set(existing.map(linkOf));
  const settled = new Set(
    existing.filter(({ status }) => status === 'approved').map((rule) => cellOf(rule)),
  );
  const result: SuggestionResult = { added: [], known: 0, unusable: [] };
  const wanted: Suggestion[] = [];
  const consider = async (suggestion: string, read: () => Suggestion): Promise<void> => {
    try {
      const found = read();
      if (seen.has(linkOf(found)) || settled.has(cellOf(found))) {
        result.known += 1;
        return;
      }
      await check(pool, found);
      seen.add(linkOf(found));
      wanted.push(found);
    } catch (error) {
      const misfit = error instanceof pg.DatabaseError && error.code === RAISED;
      if (!misfit && !(error instanceof Unusable)) {
        throw error;
      }
      result.unusable.push({ suggestion: printable(suggestion), problem: describeError(error) });
    }
  };
  for (const copy of copies) {
    const { table, column, sourceTable, sourceColumn } = copy;
    await consider(`copy ${table}.${column}=${sourceTable}.${sourceColumn}`, () =>
      readCopy(tables, copy),
    );
  }
  for (const counter of counters) {
    await consider(`counter ${counter.table}.${counter.column}`, () => ({
      kind: 'counter',
      ...findColumn(tables, counter.table, counter.column),
      sourceTable: null,
      sourceColumn: null,
      join: null,
      note: noteFrom(counter.reason),
    }));
  }
  if (wanted.length > 0) {
    await insertAsSuggester(pool, wanted, by);
    const before = new Set(existing.map(({ id }) => id));
    const isNew = new Set(wanted.map(linkOf));
    result.added = (await listRules(pool)).filter(
      (rule) => !before.has(rule.id) && isNew.has(linkOf(rule)),
    );
  }
  return result;
}

function cellOf({ table, column }: { table: string; column: string }): string {
  return JSON.stringify([table, column]);
}

function linkOf(
  rule: Pick<StoredRule, 'kind' | 'table' | 'column' | 'sourceTable' | 'sourceColumn'>,
) {
  return JSON.stringify([rule.kind, rule.table, rule.column, rule.sourceTable, rule.sourceColumn]);
}

function noteFrom(reason: string): string {
  return printable(reason).trim().slice(0, LONGEST_REASON);
}

/** Finds a table by the name that it was described with, or by its full name. */
function findTable(tables: readonly DescribedTable[], text: string): DescribedTable {
  const found = tables.find(
    ({ name }) => name === text || short(name) === text || short(name) === quote(text),
  );
  if (!found) {
    throw new Unusable(`there is no table ${text}`);
  }
  return found;
}

function findColumn(
  tables: readonly DescribedTable[],
  tableText: string,
  text: string,
): { table: string; column: string } {
  const { name, types } = findTable(tables, tableText);
  const column = Object.keys(types).find(
    (known) => known === text || pg.escapeIdentifier(known) === text,
  );
  if (column === undefined) {
    throw new Unusable(`${name} has no column ${text}`);
  }
  return { table: name, column };
}

function readCopy(tables: readonly DescribedTable[], copy: SuggestedCopy): Suggestion {
  const target = findColumn(tables, copy.table, copy.column);
  const source = findColumn(tables, copy.sourceTable, copy.sourceColumn);
  if (cellOf(target) === cellOf(source)) {
    throw new Unusable('it would be a copy of itself');
  }
  const through = findColumn(tables, copy.table, copy.through);
  const join = joinThrough(
    findTable(tables, copy.table),
    through.column,
    findTable(tables, copy.sourceTable),
  );
  if (!join) {
    throw new Unusable(
      `${quote(through.column)} of ${target.table} does not lead to one row of ${source.table}`,
    );
  }
  return {
    kind: 'copy',
    ...target,
    sourceTable: source.table,
    sourceColumn: source.column,
    join,
    note: noteFrom(copy.reason),
  };
}

/**
 * Which columns lead from one table to the other. If the database has foreign keys between them, it
 * must be the only one with this column in it. If it has none, the column is taken to hold the other
 * table's primary key. Then both need the same type, because comparing a number with a text would
 * make every later preview fail.
 */
function joinThrough(
  from: DescribedTable,
  column: string,
  to: DescribedTable,
): Record<string, string> | undefined {
  const declared = from.facts.foreignKeys.filter(({ parent }) => parent === to.name);
  if (declared.length > 0) {
    const [key, ...others] = declared.filter(({ columns }) => columns.includes(column));
    return key && others.length === 0
      ? Object.fromEntries(key.columns.map((name, n) => [name, key.parentColumns[n] ?? name]))
      : undefined;
  }
  const [only, ...others] = to.facts.pk;
  return only !== undefined && others.length === 0 && from.types[column] === to.types[only]
    ? { [column]: only }
    : undefined;
}

/** The same checks as when a person adds a rule. */
async function check(pool: Pool, rule: Suggestion): Promise<void> {
  await pool.query('select unwind.check_rule($1, $2::regclass, $3, $4::regclass, $5, $6, null)', [
    rule.kind,
    rule.table,
    rule.column,
    rule.sourceTable,
    rule.sourceColumn,
    rule.join && JSON.stringify(rule.join),
  ]);
}

async function insertAsSuggester(
  pool: Pool,
  rules: readonly Suggestion[],
  by: string,
): Promise<void> {
  await inTransaction(pool, async (tx) => {
    await tx.query('set local role unwind_ai');
    // Someone may have added the same rule a moment ago.
    await tx.query(
      `insert into unwind.rule (kind, table_name, column_name, source_table, source_column,
                                join_map, note, status, origin, created_by)
       select r.kind, r."table", r."column", r."sourceTable", r."sourceColumn", r."join", r.note,
              'suggested', 'ai', $2
       from jsonb_to_recordset($1) r (kind text, "table" text, "column" text, "sourceTable" text,
                                      "sourceColumn" text, "join" jsonb, note text)
       on conflict do nothing`,
      [JSON.stringify(rules), by],
    );
  });
}
