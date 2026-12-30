import { createHash } from 'node:crypto';
import { classify, type Classified, type Draft } from './classify.js';
import { arrange, probesFor, settle, type Ordered, type Settled } from './conflicts.js';
import { classifyCopies } from './copies.js';
import { actorRef, askId, groupQuestions, itemId } from './questions.js';
import { findWarnings } from './warnings.js';
import { foldChanges, netChangedColumns, type FoldedRow } from './fold.js';
import type { KeptChange, Plan, PlanItem, Warning, WriteItem } from './plan-types.js';
import {
  cellKey,
  indexByRow,
  rowKey,
  type History,
  type Probe,
  type Snapshot,
} from './snapshot.js';
import type { JsonText } from './values.js';
import { count, plain } from './words.js';

/** The extra facts the planner needs for this history. The loader looks them up. */
export function neededProbes(history: History): Probe[] {
  return probesFor(classify(foldChanges(history.changes), history).drafts, history);
}

/**
 * Decides what undoing an action would do. This is a pure function: it reads nothing but the
 * snapshot, changes nothing, and always gives the same plan for the same snapshot.
 */
export function planUndo(snapshot: Snapshot): Plan {
  if (snapshot.undone.chain.length > 0) {
    return alreadyUndone(snapshot);
  }
  const { rows, classified, settled, copyAsks } = decide(snapshot);
  const writes = settled.ordered.map(toWriteItem);
  const { asks, groups } = groupQuestions(
    [...classified.drafts.filter(({ ask }) => ask !== null), ...copyAsks],
    snapshot,
  );
  const notes = classified.notes.map((note) => ({
    kind: 'note' as const,
    id: itemId('note', note.table, note.pk, note.column),
    ...note,
  }));
  return assemble(snapshot, {
    items: [...writes, ...asks, ...notes],
    groups,
    warnings: findWarnings(snapshot, rows, classified, [...writes, ...asks]),
    kept: findKeptChanges(rows, snapshot),
    deferConstraints: settled.deferConstraints,
  });
}

/** The writes to carry out once a person has decided which questions to restore. */
export function writesToApply(
  snapshot: Snapshot,
  restoredAsks: ReadonlySet<string>,
): Pick<Plan, 'deferConstraints'> & { writes: WriteItem[] } {
  const { classified, copyAsks } = decide(snapshot);
  const drafts = [...classified.drafts, ...copyAsks];
  const chosen = drafts.filter((draft) => !draft.ask || restoredAsks.has(askId(draft)));
  const { ordered, deferConstraints } = arrange(chosen, classified.drafts, snapshot);
  return { writes: ordered.map(toWriteItem), deferConstraints };
}

interface Decided {
  rows: FoldedRow[];
  classified: Classified;
  settled: Settled;
  copyAsks: Draft[];
}

function decide(snapshot: Snapshot): Decided {
  const rows = foldChanges(snapshot.changes);
  const classified = classify(rows, snapshot);
  const settled = settle(classified.drafts, snapshot);
  // A cell the action changed itself has already been decided.
  const decided = new Set(
    classified.drafts.map(({ table, pk, column }) => cellKey(table, pk, column ?? '')),
  );
  const copyAsks = classifyCopies(rows, snapshot).filter(
    ({ table, pk, column }) => !decided.has(cellKey(table, pk, column ?? '')),
  );
  return { rows, classified, settled, copyAsks };
}

function assemble(
  { action }: Snapshot,
  parts: Pick<Plan, 'items' | 'groups' | 'warnings' | 'kept' | 'deferConstraints'>,
): Plan {
  const { items, warnings, deferConstraints } = parts;
  const { id, label, actor, at } = action;
  const countOf = (matches: (kind: string) => boolean): number =>
    items.filter(({ kind }) => matches(kind)).length;
  return {
    action: { id, label, actor, at },
    ...parts,
    fingerprint: fingerprint(id, items, warnings, deferConstraints),
    summary: {
      writes: countOf((kind) => kind !== 'ask' && kind !== 'note'),
      asks: countOf((kind) => kind === 'ask'),
      notes: countOf((kind) => kind === 'note'),
    },
  };
}

function alreadyUndone(snapshot: Snapshot): Plan {
  const { chain } = snapshot.undone;
  const [first = 0] = chain;
  const last = chain.at(-1) ?? first;
  // Each undo in the chain reverses the one before it, so the action is in effect after an even
  // number of them.
  const inEffect = chain.length % 2 === 0;
  const warnings: Warning[] = [
    {
      kind: 'already_undone',
      message: inEffect
        ? `This action was undone by action ${first} and then brought back. To undo it again, undo action ${last}.`
        : `This action was already undone by action ${last}. To bring it back, undo action ${last}.`,
    },
  ];
  const late = inEffect ? [] : findLateCopies(snapshot);
  const [copy] = late;
  if (copy) {
    const keys = late.map(({ pk }) => pk).slice(0, 5);
    warnings.push({
      kind: 'late_copies',
      message: `${count(late.length, copy.table)} saved around the time of the undo still hold the wrong ${plain(copy.column)}: ${keys.join(', ')}${late.length > keys.length ? ' and more' : ''}. Correct them by hand.`,
    });
  }
  return assemble(snapshot, { items: [], groups: [], warnings, kept: [], deferConstraints: false });
}

export interface LateCopy {
  table: string;
  pk: JsonText;
  column: string;
}

/**
 * Copies of the wrong value that the undo never saw. An app can read the wrong price before the
 * undo and save its order after it. No lock can prevent that.
 */
export function findLateCopies(snapshot: Snapshot): LateCopy[] {
  const planned = new Set(snapshot.undone.plannedItems);
  return classifyCopies(foldChanges(snapshot.changes), snapshot).flatMap(
    ({ ask, table, pk, column = '' }) =>
      ask === 'copied_value' && !planned.has(itemId('ask', table, pk, column))
        ? [{ table, pk, column }]
        : [],
  );
}

function toWriteItem({ draft, step }: Ordered): WriteItem {
  const { write, table, pk, column } = draft;
  if (!write) {
    throw new Error(`Nothing to write for ${rowKey(table, pk)}`);
  }
  return { id: itemId('write', table, pk, column), step, ...write };
}

/** Later changes to the same rows that this undo doesn't touch, so the preview can say so. */
function findKeptChanges(rows: readonly FoldedRow[], snapshot: Snapshot): KeptChange[] {
  const kept = new Map<string, KeptChange>();
  const laterByRow = indexByRow(snapshot.laterChanges);
  for (const row of rows) {
    const undone = new Set([...netChangedColumns(row), ...row.unrecordedChanges]);
    if (!row.before || !row.after) {
      continue;
    }
    for (const change of laterByRow.get(rowKey(row.table, row.currentPk)) ?? []) {
      if (change.op !== 'U' || change.id <= row.lastChangeId) {
        continue;
      }
      for (const column of change.touched) {
        const ignored = snapshot.rules.some(
          (rule) => rule.kind === 'ignore' && rule.table === row.table && rule.column === column,
        );
        if (undone.has(column) || ignored) {
          continue;
        }
        const key = JSON.stringify([row.table, column, change.actionId]);
        const entry = kept.get(key);
        if (entry) {
          entry.rows += 1;
        } else {
          const by = actorRef(change.actionId, snapshot);
          kept.set(key, { table: row.table, column, rows: 1, by });
        }
      }
    }
  }
  return [...kept.values()];
}

/**
 * Hashes everything the decisions depend on. A counter's current value is left out: the difference
 * is applied to whatever the value is by then, so one more sale doesn't make a preview out of date.
 * Nor does one more refusal, because the undo does the same with or without it.
 */
function fingerprint(
  actionId: number,
  items: readonly PlanItem[],
  warnings: readonly Warning[],
  deferConstraints: boolean,
): string {
  const decisions = items.map((item) => {
    if (item.kind !== 'reverse_delta') {
      return item;
    }
    const { id, kind, delta } = item;
    return { id, kind, delta };
  });
  const seen = warnings.filter(({ kind }) => kind !== 'counter_assumption' && kind !== 'refused');
  return createHash('sha256')
    .update(JSON.stringify([actionId, decisions, seen, deferConstraints]))
    .digest('hex');
}
