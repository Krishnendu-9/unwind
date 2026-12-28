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

  for (const change of changes) {
    const key = rowKey(change.table, change.pk);
    let row = byKey.get(key);
    if (row) {
      row.consistent &&= sameRow(row.after, change.before);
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
        firstChangeId: change.id,
        lastChangeId: change.id,
        schemaVersion: change.schemaVersion,
        consistent: true,
      };
      all.push(row);
      byKey.set(key, row);
    }
    if (change.newPk !== null) {
      const newKey = rowKey(change.table, change.newPk);
      const occupant = byKey.get(newKey);
      if (occupant?.after) {
        // Two rows swapped keys. Their histories can no longer be told apart.
        row.consistent = false;
        occupant.consistent = false;
      }
      row.currentPk = change.newPk;
      byKey.delete(key);
      byKey.set(newKey, row);
    }
  }
  return all.filter((row) => row.before !== null || row.after !== null);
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
export function netChangedColumns(row: FoldedRow): string[] {
  const { before, after } = row;
  if (!before || !after) {
    return [];
  }
  return Object.keys(after).filter((name) => !sameValue(before[name], after[name]));
}
