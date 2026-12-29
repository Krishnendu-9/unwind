import type { LoggedChange } from './snapshot.js';
import { rowKey } from './snapshot.js';
import { sameValue, type Cells, type JsonText } from './values.js';

/** The combined effect of one action on one row. */
export interface FoldedRow {
  table: string;
  /** The key before the action. For an inserted row, the key it was given. */
  pk: JsonText;
  /** The key after the action. Differs from `pk` only if the action changed the key. */
  currentPk: JsonText;
  /** Null if the action inserted the row. */
  before: Cells | null;
  /** Null if the action deleted the row. */
  after: Cells | null;
  /** Columns that the log doesn't have for every change. They are in neither `before` nor `after`. */
  unrecorded: readonly string[];
  /** Those of them that were given another value at least once. */
  unrecordedChanges: readonly string[];
  firstChangeId: number;
  lastChangeId: number;
  schemaVersion: number;
  /** False if the logged changes don't follow on from each other. */
  consistent: boolean;
}

/**
 * Combines several changes to the same row into one, from the earliest old row to the latest new
 * row. A row that the action both inserted and deleted is left out.
 */
export function foldChanges(changes: readonly LoggedChange[]): FoldedRow[] {
  const all: FoldedRow[] = [];
  const byKey = new Map<string, FoldedRow>();
  const parts = new Map<FoldedRow, LoggedChange[]>();
  // Keys that a row with an unclear history has left. Another row may still be there.
  const unclear = new Set<string>();

  for (const change of changes) {
    const key = rowKey(change.table, change.pk);
    let row = byKey.get(key);
    if (row) {
      row.unrecorded = union(row.unrecorded, change.unrecorded);
      row.consistent &&= sameRow(
        without(row.after, row.unrecorded),
        without(change.before, row.unrecorded),
      );
      row.after = change.after;
      row.lastChangeId = change.id;
      row.consistent &&= row.schemaVersion === change.schemaVersion;
    } else {
      row = {
        table: change.table,
        pk: change.pk,
        currentPk: change.pk,
        before: change.before,
        after: change.after,
        unrecorded: change.unrecorded,
        unrecordedChanges: [],
        firstChangeId: change.id,
        lastChangeId: change.id,
        schemaVersion: change.schemaVersion,
        consistent: !unclear.has(key),
      };
      all.push(row);
      byKey.set(key, row);
    }
    const own = parts.get(row);
    if (own) {
      own.push(change);
    } else {
      parts.set(row, [change]);
    }
    if (change.newPk !== null) {
      const newKey = rowKey(change.table, change.newPk);
      const occupant = byKey.get(newKey);
      if (occupant?.after) {
        // Two rows swapped keys. Their histories can no longer be told apart.
        row.consistent = false;
        occupant.consistent = false;
      }
      if (!row.consistent) {
        unclear.add(key);
      }
      row.currentPk = change.newPk;
      byKey.delete(key);
      byKey.set(newKey, row);
    }
  }
  for (const row of all) {
    if (row.unrecorded.length > 0) {
      const changed = (parts.get(row) ?? []).flatMap((change) => [
        ...change.unrecordedChanges,
        ...netChangedColumns(change),
      ]);
      row.unrecordedChanges = row.unrecorded.filter((name) => changed.includes(name));
      row.before = without(row.before, row.unrecorded);
      row.after = without(row.after, row.unrecorded);
    }
  }
  return all.filter((row) => row.before !== null || row.after !== null);
}

function union(a: readonly string[], b: readonly string[]): readonly string[] {
  return b.length === 0 ? a : [...new Set([...a, ...b])];
}

/** The row without some columns. */
export function without<T extends Cells | null>(cells: T, names: readonly string[]): T | Cells {
  return cells === null || names.length === 0
    ? cells
    : Object.fromEntries(Object.entries(cells).filter(([name]) => !names.includes(name)));
}

export function sameRow(a: Cells | null, b: Cells | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  const names = Object.keys(a);
  return (
    names.length === Object.keys(b).length && names.every((name) => sameValue(a[name], b[name]))
  );
}

/** Columns whose value the action changed, taking all its changes together. */
export function netChangedColumns(row: Pick<FoldedRow, 'before' | 'after'>): string[] {
  const { before, after } = row;
  if (!before || !after) {
    return [];
  }
  return Object.keys(after).filter((name) => !sameValue(before[name], after[name]));
}
