import type { ApplyResult } from '../apply.js';
import type { AskItem, Plan, PlanItem, QuestionGroup, WriteItem } from './plan-types.js';
import { rowKey } from './snapshot.js';
import { isNegative, type Cells, type JsonText } from './values.js';
import { count, NOTES, plain, printable, showActor, showValue } from './words.js';

/** One row of a list. All of it is text for a person to read. */
export interface RowView {
  /** The primary key, such as `id 7`. */
  key: string;
  /** What people call the row, if it has a name. */
  name: string | null;
  /** The value now, and what it would be after the undo. Null for whole rows. */
  now: string | null;
  undone: string | null;
  /** Who changed it after the action, and when. */
  by: string | null;
  at: string | null;
}

export interface LineView {
  text: string;
  /** When it happened. Left to the reader's own time zone. */
  at: string | null;
  /** How many rows there are. `rows` may have fewer. */
  total: number;
  rows: RowView[];
}

export interface QuestionView extends QuestionGroup {
  total: number;
  rows: RowView[];
}

/** A plan in plain words, for a page to show. */
export interface PreviewView {
  action: Plan['action'];
  fingerprint: string;
  alreadyUndone: boolean;
  /** What the undo does without asking. */
  changes: LineView[];
  /** Later changes that stay. */
  kept: LineView[];
  questions: QuestionView[];
  /** What the undo leaves alone, and why. */
  notes: string[];
  warnings: string[];
}

export interface ResultView {
  status: ApplyResult['status'];
  message: string;
  undoActionId: number | null;
  done: string[];
  /** Questions that were answered with `keep`. */
  left: string[];
  /** What else to know, such as rows to check by hand. */
  info: string[];
}

/** Finds what people call a row, from its table and primary key. */
export type NameOf = (table: string, pk: JsonText) => string | undefined;

/** Late copies have to be found by hand, so more of them are listed. */
const LATE_ROWS_SHOWN = 20;
const NAME_LENGTH = 60;
/** Columns that usually hold what people call a row, best first. */
const NAME_COLUMNS = ['name', 'title', 'full_name', 'label', 'email', 'username', 'sku', 'code'];

/** Collects the names of rows that an action changed. The names from before the action count. */
export function rowNames(
  rows: readonly { table: string; pk: JsonText; before: Cells | null; after: Cells | null }[],
): NameOf {
  const names = new Map<string, string>();
  for (const { table, pk, before, after } of rows) {
    const name = nameIn(before ?? after ?? {});
    if (name !== undefined) {
      names.set(rowKey(table, pk), name);
    }
  }
  return (table, pk) => names.get(rowKey(table, pk));
}

export function nameIn(cells: Cells): string | undefined {
  for (const column of NAME_COLUMNS) {
    const value = cells[column];
    if (value?.startsWith('"')) {
      const name = printable(String(JSON.parse(value))).trim();
      if (name !== '') {
        const letters = Array.from(name);
        return letters.length > NAME_LENGTH ? `${letters.slice(0, NAME_LENGTH).join('')}…` : name;
      }
    }
  }
  return undefined;
}

/** Puts a plan into words. At most `maxRows` rows of each line are included. */
export function describePreview(
  plan: Plan,
  { names = () => undefined, maxRows = Infinity }: { names?: NameOf; maxRows?: number } = {},
): PreviewView {
  const { action, fingerprint, warnings } = plan;
  const asks = asksById(plan);
  const rowsOf = (items: readonly (WriteItem | AskItem)[]): Pick<LineView, 'total' | 'rows'> => ({
    total: items.length,
    rows: items.slice(0, maxRows).map((item) => describeRow(item, names)),
  });
  return {
    action: {
      ...action,
      label: action.label === null ? null : printable(action.label),
      actor: action.actor === null ? null : printable(action.actor),
    },
    fingerprint,
    alreadyUndone: warnings.some(({ kind }) => kind === 'already_undone'),
    changes: groupWrites(writesOf(plan)).map(({ text, items }) => ({
      text: printable(text),
      at: null,
      ...rowsOf(items),
    })),
    kept: groupKept(plan).map(({ text, at, rows }) => ({
      text: printable(text),
      at,
      total: rows,
      rows: [],
    })),
    questions: plan.groups.map((group) => ({
      ...group,
      title: printable(group.title),
      ...rowsOf(group.itemIds.flatMap((id) => asks.get(id) ?? [])),
    })),
    notes: describeNotes(plan).map(printable),
    warnings: warnings.map(({ message }) => printable(message)),
  };
}

function describeRow(item: WriteItem | AskItem, names: NameOf): RowView {
  const write = item.kind === 'ask' ? item.write : item;
  const later = item.kind === 'ask' ? item.laterBy.at(-1) : undefined;
  const [now, undone] =
    write?.kind === 'restore_value'
      ? [showValue(write.from), showValue(write.to)]
      : write?.kind === 'reverse_delta'
        ? [write.from, write.expectedAfter]
        : [null, null];
  return {
    key: printable(showKey(item.pk)),
    name: names(item.table, item.pk) ?? null,
    now: now === null ? null : printable(now),
    undone: undone === null ? null : printable(undone),
    by: later ? printable(showActor(later)) : null,
    at: later?.at ?? null,
  };
}

/** Puts the outcome of an undo into words. */
export function describeResult(result: ApplyResult): ResultView {
  const { status, plan } = result;
  const { id } = plan.action;
  const nothing = 'Nothing was changed.';
  const view = { status, undoActionId: null, done: [], left: [], info: [] };
  switch (status) {
    case 'stale':
      return {
        ...view,
        message: `Action ${id} was not undone, because something changed after the preview. ${nothing} Look at the new preview and decide again.`,
      };
    case 'failed':
      return {
        ...view,
        message: `Action ${id} was not undone. ${nothing}`,
        info: [printable(`Reason: ${result.reason}`)],
      };
    case 'unchanged':
      return { ...view, message: `There was nothing to write for action ${id}. ${nothing}` };
    case 'needs_second_person':
      return {
        ...view,
        message: `This undo changes ${result.rows} ${result.rows === 1 ? 'row' : 'rows'}, so somebody else has to confirm it. ${nothing}`,
      };
    case 'already_undone':
      return {
        ...view,
        message: `${plan.warnings.map(({ message }) => message).join(' ')} ${nothing}`,
      };
    case 'applied':
      return {
        ...view,
        message: `Action ${id} was undone. This undo is action ${result.undoActionId}.`,
        undoActionId: result.undoActionId,
        done: groupWrites(result.written, DONE).map(({ text }) => printable(text)),
        left: describeLeft(result).map(printable),
        info: describeAftermath(result).map(printable),
      };
  }
}

type Applied = Extract<ApplyResult, { status: 'applied' }>;

function describeLeft({ kept, plan }: Applied): string[] {
  return groupBy(kept, ({ groupId }) => [groupId]).flatMap((group) => {
    const question = plan.groups.find(({ id }) => id === group[0]?.groupId);
    if (!question) {
      return [];
    }
    const some = group.length < question.itemIds.length ? ` (${group.length} of them)` : '';
    return [`${question.title}${some}`];
  });
}

function describeAftermath({ plan, sideEffects, lateCopies, lateCheckFailed }: Applied): string[] {
  const lines = sideEffects.map(
    ({ table, rows }) => `App triggers also changed ${count(rows, table)}`,
  );
  for (const group of groupBy(lateCopies, ({ table, column }) => [table, column])) {
    const [first] = group;
    if (first) {
      const one = group.length === 1;
      const shown = group.slice(0, LATE_ROWS_SHOWN).map(({ pk }) => showKey(pk));
      const more = group.length > shown.length ? ` and ${group.length - shown.length} more` : '';
      lines.push(
        `${count(group.length, first.table)} ${one ? 'was' : 'were'} saved after the preview and may hold a wrong ${plain(first.column)}: ${shown.join(', ')}${more}. Nothing was done with ${one ? 'it' : 'them'}. Check by hand.`,
      );
    }
  }
  if (lateCheckFailed !== null) {
    lines.push(
      `Unwind could not check whether something was saved with a wrong value while the undo ran. Look at the preview of action ${plan.action.id} again to find out.`,
    );
  }
  return lines;
}

export function writesOf({ items }: Pick<Plan, 'items'>): WriteItem[] {
  return items.filter((item): item is WriteItem => item.kind !== 'ask' && item.kind !== 'note');
}

export function asksById({ items }: Pick<Plan, 'items'>): Map<string, AskItem> {
  return new Map(
    items.filter((item): item is AskItem => item.kind === 'ask').map((item) => [item.id, item]),
  );
}

/** The words that differ between what an undo will do and what it did. */
interface Tense {
  goes: string;
  is: string;
  are: string;
  has: string;
  becomes: string;
}
const PLANNED: Tense = { goes: 'goes', is: 'is', are: 'are', has: 'has', becomes: 'becomes' };
const DONE: Tense = { goes: 'went', is: 'was', are: 'were', has: 'had', becomes: 'became' };

export function groupWrites(
  writes: readonly WriteItem[],
  tense = PLANNED,
): { text: string; items: readonly WriteItem[] }[] {
  return groupBy(writes, (item) => [item.kind, item.table, columnOf(item)]).map((items) => ({
    text: describeWrites(items, tense),
    items,
  }));
}

/** Later changes that stay. `at` is null if there were several. */
export function groupKept({
  kept,
}: Pick<Plan, 'kept'>): { text: string; at: string | null; rows: number }[] {
  return groupBy(kept, ({ table, column, by }) => [table, column, by.actor]).flatMap((group) => {
    const [first] = group;
    if (!first) {
      return [];
    }
    const rows = group.reduce((sum, change) => sum + change.rows, 0);
    const { table, column, by } = first;
    return {
      text: `${count(rows, table)}: ${plain(column)} keeps the later change by ${showActor(by)}`,
      at: group.length === 1 ? by.at : null,
      rows,
    };
  });
}

export function describeNotes({ items }: Pick<Plan, 'items'>): string[] {
  const notes = items.filter((item) => item.kind === 'note');
  return groupBy(notes, (item) => [item.reason, item.table, item.column ?? '']).flatMap((group) => {
    const [first] = group;
    return first
      ? [NOTES[first.reason](count(group.length, first.table), plain(first.column ?? ''))]
      : [];
  });
}

function describeWrites(
  group: readonly WriteItem[],
  { goes, is, are, has, becomes }: Tense,
): string {
  const [first] = group;
  if (!first) {
    return '';
  }
  const rows = count(group.length, first.table);
  switch (first.kind) {
    case 'restore_value':
      return `${rows}: ${plain(first.column)} ${goes} back to the old value`;
    case 'reverse_delta': {
      const column = plain(first.column);
      if (group.length > 1) {
        return `${rows}: ${column} ${is} corrected by the difference, and later changes ${are} kept`;
      }
      const amount = isNegative(first.delta)
        ? `${first.delta.slice(1)} added back`
        : `${first.delta} taken off again`;
      return `${rows}: ${column} ${has} ${amount} (${first.from} ${becomes} ${first.expectedAfter}), and later changes ${are} kept`;
    }
    case 'reinsert_row':
      return `${rows} put back`;
    case 'delete_row':
      return `${rows} added by the action removed again`;
  }
}

function columnOf(item: PlanItem): string {
  return 'column' in item ? (item.column ?? '') : '';
}

/** `{"id": 7}` becomes "id 7". */
export function showKey(pk: JsonText): string {
  return pk.slice(1, -1).replace(/"((?:[^"\\]|\\.)*)": /g, (_match, name: string) => `${name} `);
}

export function groupBy<T>(items: readonly T[], keyOf: (item: T) => unknown[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = JSON.stringify(keyOf(item));
    const group = groups.get(key);
    if (group) {
      group.push(item);
    } else {
      groups.set(key, [item]);
    }
  }
  return [...groups.values()];
}
