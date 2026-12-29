import type { Draft } from './classify.js';
import type { FoldedRow } from './fold.js';
import { netChangedColumns } from './fold.js';
import { cellKey, indexByRow, rowKey, type History } from './snapshot.js';
import { sameValue, type JsonText } from './values.js';

interface Origin {
  mistaken: JsonText;
  corrected: JsonText;
}

/**
 * Finds values that were copied while the original was affected by the action. Every copy written in
 * that time counts, not only those that hold the exact wrong value: someone may have raised the
 * wrong price by 10% before the copy was made.
 */
export function classifyCopies(rows: readonly FoldedRow[], history: History): Draft[] {
  const drafts: Draft[] = [];
  const origins = new Map<string, Origin>();
  const ownRows = new Map<string, FoldedRow>();
  for (const row of rows) {
    ownRows.set(rowKey(row.table, row.currentPk), row);
    for (const column of netChangedColumns(row)) {
      const mistaken = row.after?.[column];
      const corrected = row.before?.[column];
      if (mistaken !== undefined && corrected !== undefined) {
        origins.set(cellKey(row.table, row.currentPk, column), { mistaken, corrected });
      }
    }
  }

  const laterByRow = indexByRow(history.laterChanges);
  // The loader lists a copy before any copies that were taken from it.
  for (const copy of history.copies) {
    const { table, pk, column, source } = copy;
    const cell = cellKey(table, pk, column);
    const origin = origins.get(cellKey(source.table, source.pk, source.column));
    const now = history.currentRows[rowKey(table, pk)]?.[column];
    if (!origin || now === undefined || origins.has(cell)) {
      continue;
    }
    origins.set(cell, origin);

    const sourceChangedAgain = (laterByRow.get(rowKey(source.table, source.pk)) ?? []).some(
      (change) =>
        change.touched.includes(source.column) &&
        change.id > source.since &&
        change.id < copy.lastWriteId,
    );
    const matchesOldValue = sameValue(now, origin.corrected);
    if (matchesOldValue && !sourceChangedAgain && copy.firstWriteId === copy.lastWriteId) {
      // It was copied from the old value, just before the mistake was saved.
      continue;
    }
    drafts.push({
      row: ownRows.get(rowKey(table, pk)) ?? copiedRow(table, pk, copy.lastWriteId),
      table,
      pk,
      column,
      ask: matchesOldValue
        ? 'copy_same_as_before'
        : sameValue(now, origin.mistaken)
          ? 'copied_value'
          : 'copied_after_change',
      write: matchesOldValue
        ? null
        : { kind: 'restore_value', table, pk, column, from: now, to: origin.corrected },
      laterBy: [],
    });
  }
  return drafts;
}

function copiedRow(table: string, pk: JsonText, changeId: number): FoldedRow {
  return {
    table,
    pk,
    currentPk: pk,
    before: null,
    after: null,
    unrecorded: [],
    unrecordedChanges: [],
    firstChangeId: changeId,
    lastChangeId: changeId,
    schemaVersion: 0,
    consistent: true,
  };
}
