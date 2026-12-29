import { createHash } from 'node:crypto';
import { classify, type Classified, type Draft } from './classify.js';
import { arrange, probesFor, settle, type Ordered, type Settled } from './conflicts.js';
import { classifyCopies } from './copies.js';
import { foldChanges, netChangedColumns, type FoldedRow } from './fold.js';
import type {
  ActorRef,
  AskItem,
  KeptChange,
  Plan,
  PlanItem,
  QuestionGroup,
  Warning,
  WriteItem,
} from './plan-types.js';
import {
  cellKey,
  indexByRow,
  rowKey,
  type History,
  type Probe,
  type Refusal,
  type Snapshot,
} from './snapshot.js';
import type { JsonText } from './values.js';
import {
  count,
  describeForeignCode,
  optionLabels,
  plain,
  QUESTIONS,
  REFUSALS_MISSING,
  showActors,
} from './words.js';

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

function itemId(prefix: string, table: string, pk: JsonText, column?: string): string {
  return `${prefix} ${rowKey(table, pk)}${column === undefined ? '' : ` ${column}`}`;
}

/** The row that has a deleted row's key now can have a question too, and needs another id. */
function askId({ ask, table, pk, column }: Draft): string {
  return itemId(ask === 'key_taken' ? 'ask deleted' : 'ask', table, pk, column);
}

function toWriteItem({ draft, step }: Ordered): WriteItem {
  const { write, table, pk, column } = draft;
  if (!write) {
    throw new Error(`Nothing to write for ${rowKey(table, pk)}`);
  }
  return { id: itemId('write', table, pk, column), step, ...write };
}

/** Puts questions that a person would answer the same way into one group. */
function groupQuestions(
  drafts: readonly Draft[],
  snapshot: Snapshot,
): { asks: AskItem[]; groups: QuestionGroup[] } {
  const grouped = new Map<string, { drafts: Draft[]; laterBy: ActorRef[] }>();
  for (const draft of drafts) {
    const laterBy = [...new Set(draft.laterBy)].map((id) => actorRef(id, snapshot));
    const actors = laterBy.map(({ actor }) => actor ?? '').sort();
    const key = JSON.stringify([
      draft.ask,
      draft.table,
      draft.column,
      draft.write !== null,
      actors,
    ]);
    const group = grouped.get(key) ?? { drafts: [], laterBy: [] };
    group.drafts.push(draft);
    group.laterBy = group.laterBy.concat(laterBy);
    grouped.set(key, group);
  }

  const asks: AskItem[][] = [];
  const groups: QuestionGroup[] = [];
  for (const group of grouped.values()) {
    const [first] = group.drafts;
    const reason = first?.ask;
    if (!first || !reason) {
      continue;
    }
    const groupId = `q${groups.length + 1}`;
    const items = group.drafts.map((draft): AskItem => ({
      kind: 'ask',
      id: askId(draft),
      groupId,
      reason,
      table: draft.table,
      pk: draft.pk,
      ...(draft.column === undefined ? {} : { column: draft.column }),
      write: draft.write,
      laterBy: [...new Set(draft.laterBy)].map((id) => actorRef(id, snapshot)),
    }));
    asks.push(items);
    groups.push({
      id: groupId,
      title: QUESTIONS[reason].title(
        count(items.length, first.table),
        plain(first.column ?? ''),
        showActors(group.laterBy),
      ),
      explanation: QUESTIONS[reason].explanation,
      itemIds: items.map(({ id }) => id),
      options: optionLabels(reason, first.write !== null),
      defaultAnswer: 'keep',
    });
  }
  return { asks: asks.flat(), groups };
}

function actorRef(actionId: number, snapshot: Snapshot): ActorRef {
  const action = snapshot.laterActions[actionId];
  if (!action) {
    throw new Error(`The snapshot is missing action ${actionId}`);
  }
  return { actionId, actor: action.actor, label: action.label, at: action.at };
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

function findWarnings(
  snapshot: Snapshot,
  rows: readonly FoldedRow[],
  classified: Classified,
  items: readonly PlanItem[],
): Warning[] {
  const warnings: Warning[] = [];
  const add = (kind: Warning['kind'], message: string): void => {
    warnings.push({ kind, message });
  };
  const names = (values: Iterable<string>): string =>
    [...new Set(values)]
      .map((name) => name.replace(/\bpublic\./g, ''))
      .sort()
      .join(', ');

  if (classified.assumedCounters.size > 0) {
    add(
      'counter_assumption',
      `${names(classified.assumedCounters)} also changed later. This assumes those changes added or subtracted. If someone typed in a counted total, check the result.`,
    );
  }
  if (classified.external.size > 0) {
    add(
      'external',
      `The action set ${names(classified.external)}, which stands for something outside the database, such as an email or a payment. Unwind can't reverse that and leaves the value alone.`,
    );
  }

  const written = new Map<string, Set<'I' | 'U' | 'D'>>();
  for (const item of items) {
    const write = item.kind === 'ask' ? item.write : item.kind === 'note' ? null : item;
    if (write) {
      const ops = written.get(write.table) ?? new Set();
      ops.add(write.kind === 'reinsert_row' ? 'I' : write.kind === 'delete_row' ? 'D' : 'U');
      written.set(write.table, ops);
    }
  }
  const triggers = [...written].flatMap(([table, ops]) =>
    (snapshot.tables[table]?.triggers ?? [])
      .filter(({ events }) => events.some((event) => ops.has(event)))
      .map(({ name }) => `${name} (on ${table})`),
  );
  if (triggers.length > 0) {
    add(
      'app_triggers',
      `These app triggers will run during the undo: ${names(triggers)}. Check they're safe.`,
    );
  }
  const foreign = [...written.keys()].flatMap((table) => snapshot.tables[table]?.foreignCode ?? []);
  if (foreign.length > 0) {
    add('untrusted_code', `${describeForeignCode(foreign)}. Until then, the undo is refused.`);
  }
  const unchecked = [...written].flatMap(([table, ops]) => {
    const { uncheckedIndexes = [], uncheckedKeys = [] } = snapshot.tables[table] ?? {};
    return ops.has('I') || ops.has('U') ? [...uncheckedIndexes, ...uncheckedKeys] : uncheckedKeys;
  });
  if (unchecked.length > 0) {
    add(
      'unchecked_index',
      `Unwind can't check these constraints in advance: ${names(unchecked)}. If one is broken, the whole undo stops and nothing changes.`,
    );
  }

  const incomplete = rows
    .filter(({ before, after }) => !before || !after)
    .flatMap(({ table, unrecorded }) => {
      // PostgreSQL works out a generated column again.
      const columns = snapshot.tables[table]?.columns ?? [];
      return unrecorded
        .filter((column) => !columns.some(({ name, generated }) => name === column && generated))
        .map((column) => `${table}.${column}`);
    });
  if (incomplete.length > 0) {
    add(
      'not_recorded',
      `The log doesn't hold ${names(incomplete)}. Once such a row is deleted, it can only come back without that.`,
    );
  }

  const deletedFrom = new Set(rows.filter(({ after }) => !after).map(({ table }) => table));
  const unrecorded = Object.values(snapshot.tables)
    .filter(
      ({ schemaVersion, foreignKeys }) =>
        schemaVersion === null &&
        foreignKeys.some(
          ({ parent, onDelete }) => onDelete !== 'nothing' && deletedFrom.has(parent),
        ),
    )
    .map(({ name }) => name);
  if (unrecorded.length > 0) {
    add(
      'unrecorded_children',
      `Deleting these rows may also have deleted or changed rows in ${names(unrecorded)}. Those tables aren't tracked, so Unwind can't put them back.`,
    );
  }

  const events = snapshot.events.map(({ kind, table, detail }) =>
    kind === 'truncate' ? `${table} was emptied with TRUNCATE` : `${table} was altered (${detail})`,
  );
  if (events.length > 0) {
    add(
      'uncovered_event',
      `Since the action, ${names(events)}. The log may be missing changes from that time.`,
    );
  }

  if (snapshot.refusals.length > 0) {
    add('refused', describeRefusals(snapshot.refusals));
  }
  if (snapshot.refusalsMissing) {
    add('refused', REFUSALS_MISSING);
  }

  for (const { table, changes, own } of snapshot.erasures) {
    if (own) {
      add(
        'erased',
        `${changes} ${changes === 1 ? 'change' : 'changes'} to ${table} ${changes === 1 ? 'was' : 'were'} erased from the log. This undo leaves out what the action did to those rows.`,
      );
    } else if (snapshot.rules.some((rule) => rule.kind === 'copy' && rule.table === table)) {
      add(
        'erased',
        `Rows of ${table} were erased from the log after the action. If they copied a wrong value, Unwind can't tell.`,
      );
    }
  }

  const broken = snapshot.rules.filter(
    ({ table, column, sourceTable, sourceColumn }) =>
      !hasColumn(snapshot, table, column) ||
      (sourceTable !== null && !hasColumn(snapshot, sourceTable, sourceColumn ?? '')),
  );
  for (const rule of broken) {
    add(
      'broken_rule',
      `Rule ${rule.id} (${rule.kind} ${rule.table}.${rule.column}) names a table or column that no longer exists, so it isn't used.`,
    );
  }

  const unruled = rows.flatMap((row) =>
    netChangedColumns(row)
      .filter((column) => !isCoveredByRule(snapshot, row.table, column))
      .map((column) => `${row.table}.${column}`),
  );
  if (unruled.length > 0) {
    add(
      'no_rules',
      `No rule mentions ${names(unruled)}. If a value was copied to another table, or is a counter, Unwind doesn't know.`,
    );
  }
  return warnings;
}

const REFUSALS_SHOWN = 3;

/** Names what was refused most often. Whether the action was the reason is for a person to judge. */
function describeRefusals(refusals: readonly Refusal[]): string {
  const times = new Map<string, number>();
  for (const { label, reason } of refusals) {
    const what = `${label ?? 'no description'}${reason === null ? '' : ` (${reason})`}`;
    times.set(what, (times.get(what) ?? 0) + 1);
  }
  const kinds = [...times].sort(([, a], [, b]) => b - a);
  const shown = kinds
    .slice(0, REFUSALS_SHOWN)
    .map(([what, n]) => (n === 1 ? what : `${what}, ${n} times`));
  const hidden = kinds.length - shown.length;
  const one = refusals.length === 1;
  return `${refusals.length} ${one ? 'attempt' : 'attempts'} involving the same rows ${one ? 'was' : 'were'} refused later, and this action may be the reason: ${shown.join('; ')}${hidden > 0 ? `; and ${hidden} more` : ''}. An undo can't bring back what was never saved.`;
}

function hasColumn(snapshot: Snapshot, table: string, column: string): boolean {
  return snapshot.tables[table]?.columns.some(({ name }) => name === column) ?? false;
}

function isCoveredByRule(snapshot: Snapshot, table: string, column: string): boolean {
  return (
    (snapshot.tables[table]?.columns.some(({ name, generated }) => name === column && generated) ??
      false) ||
    snapshot.rules.some(
      (rule) =>
        (rule.kind !== 'redact' && rule.table === table && rule.column === column) ||
        (rule.sourceTable === table && rule.sourceColumn === column),
    )
  );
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
