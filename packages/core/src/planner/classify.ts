import { netChangedColumns, sameRow, without, type FoldedRow } from './fold.js';
import type { AskReason, NoteReason, Write } from './plan-types.js';
import {
  indexByRow,
  rowKey,
  type History,
  type LaterChange,
  type Rule,
  type TableFacts,
} from './snapshot.js';
import { isNegative, sameValue, subtract, type Cells, type JsonText } from './values.js';

/** A possible write. It goes ahead unless `ask` says why a person has to decide. */
export interface Draft {
  row: FoldedRow;
  table: string;
  pk: JsonText;
  column?: string;
  ask: AskReason | null;
  /** Null if the undo can't be offered at all. */
  write: Write | null;
  laterBy: number[];
}

export interface DraftNote {
  reason: NoteReason;
  table: string;
  pk: JsonText;
  column?: string;
}

export interface Classified {
  drafts: Draft[];
  notes: DraftNote[];
  /** `table.column` of values that stand for something outside the database. */
  external: Set<string>;
  /** `table.column` of counters that also changed after the action. */
  assumedCounters: Set<string>;
}

/** Decides, row by row, what undoing the action would mean. Clashes between rows come later. */
export function classify(rows: readonly FoldedRow[], history: History): Classified {
  const result: Classified = {
    drafts: [],
    notes: [],
    external: new Set(),
    assumedCounters: new Set(),
  };
  const laterByRow = indexByRow(history.laterChanges);
  for (const row of rows) {
    const later = (laterByRow.get(rowKey(row.table, row.currentPk)) ?? []).filter(
      (change) => change.id > row.lastChangeId,
    );
    classifyRow(row, later, history, result);
  }
  return result;
}

function classifyRow(
  row: FoldedRow,
  later: LaterChange[],
  history: History,
  result: Classified,
): void {
  const facts = history.tables[row.table];
  const note = (reason: NoteReason): void => {
    result.notes.push({ reason, table: row.table, pk: row.currentPk });
  };
  if (!facts || facts.schemaVersion === null) {
    note('not_tracked');
    return;
  }
  if (!row.consistent) {
    note('unclear_history');
    return;
  }
  if (later.some((change) => change.newPk !== null && sameValue(change.pk, row.currentPk))) {
    note('key_changed_later');
    return;
  }
  const context: RowContext = {
    row,
    facts,
    history,
    result,
    later,
    note,
    current: history.currentRows[rowKey(row.table, row.currentPk)],
    outdated: facts.schemaVersion !== row.schemaVersion || facts.drift !== null,
  };
  if (row.before && row.after) {
    classifyUpdate(context, row.before, row.after);
  } else if (row.before) {
    classifyDelete(context, row.before);
  } else if (row.after) {
    classifyInsert(context, row.after);
  }
}

interface RowContext {
  row: FoldedRow;
  facts: TableFacts;
  history: History;
  result: Classified;
  later: LaterChange[];
  note: (reason: NoteReason) => void;
  current: Cells | undefined;
  /** The table's definition changed since the action, so there may be a gap in the log. */
  outdated: boolean;
}

function classifyUpdate(context: RowContext, before: Cells, after: Cells): void {
  const { row, facts, history, result, later, current } = context;
  if (!current || later.some((change) => change.op === 'D')) {
    context.note('deleted_later');
    return;
  }
  for (const column of row.unrecordedChanges) {
    const kind = columnRule(history.rules, row.table, column)?.kind;
    if (kind === 'external') {
      result.external.add(`${row.table}.${column}`);
    } else if (
      kind !== 'ignore' &&
      !facts.columns.some(({ name, generated }) => name === column && generated)
    ) {
      result.drafts.push({
        row,
        table: row.table,
        pk: row.currentPk,
        column,
        ask: 'not_recorded',
        write: null,
        laterBy: later.filter((change) => change.touched.includes(column)).map(actionOf),
      });
    }
  }
  for (const column of netChangedColumns(row)) {
    const from = after[column];
    const to = before[column];
    const known = facts.columns.find(({ name }) => name === column);
    const rule = columnRule(history.rules, row.table, column);
    if (known?.generated || rule?.kind === 'ignore') {
      continue;
    }
    if (rule?.kind === 'external') {
      result.external.add(`${row.table}.${column}`);
      continue;
    }

    const now = current[column];
    const draft: Draft = {
      row,
      table: row.table,
      pk: row.currentPk,
      column,
      ask: null,
      write: null,
      laterBy: later.filter((change) => change.touched.includes(column)).map(actionOf),
    };
    result.drafts.push(draft);
    if (!known || now === undefined || from === undefined || to === undefined) {
      draft.ask = 'schema_changed';
    } else if (rule?.kind === 'counter') {
      classifyCounter(context, draft, rule, { column, from, to, now });
    } else if (sameValue(now, to)) {
      // The value is back, but that doesn't make it right: a price doubled by mistake and then halved
      // on purpose should be half of the old one. There is nothing to write, only something to check.
      draft.ask =
        draft.laterBy.length > 0
          ? 'same_as_before'
          : context.outdated
            ? 'schema_changed'
            : 'changed_unrecorded';
    } else {
      draft.write = {
        kind: 'restore_value',
        table: row.table,
        pk: draft.pk,
        column,
        from: now,
        to,
      };
      if (known.fixed) {
        draft.write = null;
      }
      draft.ask = isKeyColumn(history, facts, column)
        ? 'key_changed'
        : context.outdated
          ? 'schema_changed'
          : draft.laterBy.length > 0
            ? 'changed_later'
            : sameValue(now, from)
              ? null
              : 'changed_unrecorded';
    }
  }
}

function classifyCounter(
  context: RowContext,
  draft: Draft,
  rule: Rule,
  { column, from, to, now }: { column: string; from: JsonText; to: JsonText; now: JsonText },
): void {
  const { row, result } = context;
  const delta = subtract(from, to);
  const expectedAfter = delta === undefined ? undefined : subtract(now, delta);
  if (delta === undefined || expectedAfter === undefined) {
    draft.ask = 'not_a_number';
    return;
  }
  draft.write = {
    kind: 'reverse_delta',
    table: row.table,
    pk: draft.pk,
    column,
    delta,
    from: now,
    expectedAfter,
  };
  const aboveMinimum = subtract(expectedAfter, rule.minValue ?? '0');
  if (context.outdated) {
    draft.ask = 'schema_changed';
  } else if (aboveMinimum === undefined || isNegative(aboveMinimum)) {
    draft.ask = 'below_minimum';
  } else if (draft.laterBy.length > 0) {
    result.assumedCounters.add(`${row.table}.${column}`);
  } else if (!sameValue(now, from)) {
    draft.ask = 'changed_unrecorded';
  }
}

function classifyDelete(context: RowContext, before: Cells): void {
  const { row, facts, history, result, later } = context;
  const current = history.currentRows[rowKey(row.table, row.pk)];
  if (current && sameRow(without(current, row.unrecorded), before)) {
    context.note('already_back');
    return;
  }
  const columns = new Map(facts.columns.map((column) => [column.name, column]));
  const names = [...Object.keys(before), ...row.unrecorded];
  const stillFits =
    names.every((name) => columns.has(name)) &&
    !row.unrecorded.some((name) => columns.get(name)?.required);
  const kept = Object.entries(before).filter(([name]) => !columns.get(name)?.generated);
  const missing = row.unrecorded.filter((name) => !columns.get(name)?.generated);
  const possible = !current && stillFits;
  result.drafts.push({
    row,
    table: row.table,
    pk: row.pk,
    ask: current
      ? 'key_taken'
      : missing.length > 0
        ? 'not_recorded'
        : context.outdated
          ? 'schema_changed'
          : later.length > 0
            ? 'recreated_later'
            : null,
    write: possible
      ? { kind: 'reinsert_row', table: row.table, pk: row.pk, row: Object.fromEntries(kept) }
      : null,
    laterBy: later.map(actionOf),
  });
}

function classifyInsert(context: RowContext, after: Cells): void {
  const { row, facts, history, result, later, current } = context;
  if (!current || later.some((change) => change.op === 'D')) {
    context.note('already_deleted');
    return;
  }
  const matters = (column: string): boolean =>
    columnRule(history.rules, row.table, column)?.kind !== 'ignore' &&
    !facts.columns.some(({ name, generated }) => name === column && generated);

  for (const [column, value] of Object.entries(after)) {
    if (value !== 'null' && columnRule(history.rules, row.table, column)?.kind === 'external') {
      result.external.add(`${row.table}.${column}`);
    }
  }
  for (const column of row.unrecorded) {
    if (columnRule(history.rules, row.table, column)?.kind === 'external') {
      result.external.add(`${row.table}.${column}`);
    }
  }
  const touches = later.filter((change) => change.touched.some(matters));
  const differs = Object.keys(after).some(
    (column) => matters(column) && !sameValue(after[column], current[column]),
  );
  result.drafts.push({
    row,
    table: row.table,
    pk: row.currentPk,
    ask: context.outdated
      ? 'schema_changed'
      : touches.length > 0
        ? 'changed_after_insert'
        : differs
          ? 'changed_unrecorded'
          : null,
    write: { kind: 'delete_row', table: row.table, pk: row.currentPk },
    laterBy: touches.map(actionOf),
  });
}

function actionOf(change: LaterChange): number {
  return change.actionId;
}

/** The rule for a column itself. If there are several, the most cautious one wins. */
function columnRule(rules: readonly Rule[], table: string, column: string): Rule | undefined {
  const own = rules.filter((rule) => rule.table === table && rule.column === column);
  return (
    own.find((rule) => rule.kind === 'external') ??
    own.find((rule) => rule.kind === 'ignore') ??
    own.find((rule) => rule.kind === 'counter')
  );
}

/** Whether a column identifies the row, either as its primary key or for other tables. */
function isKeyColumn(history: History, facts: TableFacts, column: string): boolean {
  return (
    facts.pk.includes(column) ||
    Object.values(history.tables).some((table) =>
      table.foreignKeys.some(
        (key) => key.parent === facts.name && key.parentColumns.includes(column),
      ),
    )
  );
}
