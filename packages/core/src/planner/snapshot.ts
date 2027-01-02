import { canonical, toJsonObject, type Cells, type JsonText } from './values.js';

/** Everything the planner knows. The loader fills it in, and the planner reads nothing else. */
export interface Snapshot extends History {
  /** Answers to `neededProbes(history)`, by probe key: primary keys of the matching rows. */
  matches: Readonly<Record<string, readonly JsonText[]>>;
}

/** What is known before the planner asks for further facts. */
export interface History {
  action: ActionInfo;
  /** The action's own changes, in the order they happened. */
  changes: readonly LoggedChange[];
  /** Changes by other actions to the same rows, and to rows that copies were taken from. */
  laterChanges: readonly LaterChange[];
  /** The actions behind `laterChanges`, by id. */
  laterActions: Readonly<Record<number, ActionInfo>>;
  /** Current rows, by `rowKey`. A row that doesn't exist is left out. */
  currentRows: Readonly<Record<string, Cells>>;
  copies: readonly WrittenCopy[];
  tables: Readonly<Record<string, TableFacts>>;
  rules: readonly Rule[];
  events: readonly UncoveredEvent[];
  erasures: readonly Erasure[];
  /** Refusals after the action that involve its rows. */
  refusals: readonly Refusal[];
  /** Whether so many were reported after the action that some weren't kept. */
  refusalsMissing: boolean;
  undone: UndoHistory;
}

/** What earlier undos did to the action. */
export interface UndoHistory {
  /** The action's undo, the undo of that undo, and so on. Empty if it was never undone. */
  chain: readonly number[];
  /** Ids of the items in the plan that was carried out. */
  plannedItems: readonly string[];
}

export interface ActionInfo {
  id: number;
  label: string | null;
  actor: string | null;
  source: 'app' | 'unwind' | 'unknown';
  /** UTC, ISO 8601. */
  at: string;
}

export interface LoggedChange {
  id: number;
  table: string;
  op: 'I' | 'U' | 'D';
  pk: JsonText;
  /** Set only if the change moved the row to another primary key. */
  newPk: JsonText | null;
  before: Cells | null;
  after: Cells | null;
  /** Columns whose value the log doesn't have. They are missing from `before` and `after`. */
  unrecorded: readonly string[];
  /** Those of them that the change gave another value. */
  unrecordedChanges: readonly string[];
  schemaVersion: number;
}

export interface LaterChange {
  id: number;
  actionId: number;
  table: string;
  op: 'I' | 'U' | 'D';
  pk: JsonText;
  newPk: JsonText | null;
  /** Columns the update changed or named, including those saved with the same value. */
  touched: readonly string[];
}

/** A row that was written after the mistake and matches an approved copy rule. */
export interface WrittenCopy {
  table: string;
  pk: JsonText;
  column: string;
  firstWriteId: number;
  lastWriteId: number;
  source: { table: string; pk: JsonText; column: string; since: number };
}

export interface TableFacts {
  name: string;
  /** Null if the table isn't tracked. */
  schemaVersion: number | null;
  /** Set if the table no longer matches what was stored when it was last tracked. */
  drift: string | null;
  /** Whether row-level security can keep rows from the current database user. */
  hidesRows: boolean;
  /** Code that would run with our rights and that nobody has approved. */
  foreignCode: readonly ForeignCode[];
  pk: readonly string[];
  columns: readonly ColumnFacts[];
  uniques: readonly { columns: readonly string[]; nullsEqual: boolean }[];
  /** Unique indexes on expressions or part of the table, and exclusion constraints. */
  uncheckedIndexes: readonly string[];
  /** Foreign keys with a period, to or from this table. */
  uncheckedKeys: readonly string[];
  foreignKeys: readonly ForeignKey[];
  /** The app's own triggers. */
  triggers: readonly { name: string; events: readonly ('I' | 'U' | 'D')[] }[];
}

export interface ForeignCode {
  /** Such as `function public.touch()` or `trigger touch on public.products`. */
  name: string;
  owner: string;
  /** Whether it already runs when a row is read, and not only when one is written. */
  onRead: boolean;
}

export interface ColumnFacts {
  name: string;
  generated: boolean;
  /** GENERATED ALWAYS AS IDENTITY. PostgreSQL never lets an update choose its value. */
  fixed: boolean;
  /** Whether a new row must give a value, because the column is NOT NULL and has no default. */
  required: boolean;
  /** Whether a rule keeps its values out of the log. */
  redacted: boolean;
}

export interface ForeignKey {
  columns: readonly string[];
  parent: string;
  parentColumns: readonly string[];
  /**
   * Whether PostgreSQL wants a parent with exactly these values. Not if the key isn't enforced, or if
   * it has a period, which several rows can cover together.
   */
  exact: boolean;
  /** What happens to the child when its parent is deleted. */
  onDelete: 'nothing' | 'delete' | 'overwrite';
  deferrable: boolean;
}

export interface Rule {
  id: number;
  kind: 'counter' | 'copy' | 'ignore' | 'external' | 'redact';
  table: string;
  column: string;
  sourceTable: string | null;
  sourceColumn: string | null;
  /** For copy rules: column of `table` to the column of `sourceTable` it refers to. */
  join: Readonly<Record<string, string>> | null;
  minValue: JsonText | null;
}

/** Log entries that were removed because someone asked for their data to be erased. */
export interface Erasure {
  table: string;
  changes: number;
  /** Whether they belonged to the action itself, or to a later one. */
  own: boolean;
}

/** Something the app refused to do, as the app reported it. */
export interface Refusal {
  label: string | null;
  reason: string | null;
  actor: string | null;
  /** UTC, ISO 8601. */
  at: string;
}

export interface UncoveredEvent {
  kind: 'truncate' | 'ddl' | 'untracked_write';
  table: string;
  detail: string;
}

export function rowKey(table: string, pk: JsonText): string {
  return `${table} ${canonical(pk)}`;
}

export function cellKey(table: string, pk: JsonText, column: string): string {
  return `${rowKey(table, pk)} ${column}`;
}

/** Groups later changes by row, under both keys if a change moved the row. */
export function indexByRow(changes: readonly LaterChange[]): Map<string, LaterChange[]> {
  const index = new Map<string, LaterChange[]>();
  for (const change of changes) {
    const keys = new Set([change.pk, change.newPk ?? change.pk]);
    for (const pk of keys) {
      const key = rowKey(change.table, pk);
      const list = index.get(key);
      if (list) {
        list.push(change);
      } else {
        index.set(key, [change]);
      }
    }
  }
  return index;
}

/** A question for the loader: which rows of `table` hold these values? */
export interface Probe {
  table: string;
  values: Cells;
  /** Whether two nulls count as equal. */
  nullsEqual: boolean;
  /** Whether it looks for rows that point at one that may be deleted. */
  children: boolean;
}

export function probeKey(probe: Probe): string {
  return `${probe.table} ${canonical(toJsonObject(probe.values))}`;
}
