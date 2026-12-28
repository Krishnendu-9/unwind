import type { ApplyResult } from '../apply.js';
import type { AskItem, Plan, PlanItem, Write, WriteItem } from './plan-types.js';
import { isNegative, type JsonText } from './values.js';
import { count, NOTES, plain, printable, showActor, showValue } from './words.js';

export interface RenderOptions {
  /** Show every row instead of the first few of each group. */
  expand?: boolean;
  /** Time zone for the times shown, such as `Asia/Kolkata`. Defaults to this computer's. */
  timeZone?: string;
}

const ROWS_SHOWN = 3;
/** Late copies have to be found by hand, so more of them are listed. */
const LATE_ROWS_SHOWN = 20;

/** Joins lines into text. Nothing inside a line can start another one. */
export function toText(lines: readonly string[]): string {
  return `${lines.map(printable).join('\n')}\n`;
}

/** Writes a plan as the text a person reads before deciding. */
export function renderPlan(plan: Plan, options: RenderOptions = {}): string {
  const { action, groups, items, kept, warnings } = plan;
  const time = (at: string): string => formatTime(at, options.timeZone);
  const lines = [
    `Undo preview for action ${action.id}: ${action.label ?? 'no description'}`,
    `Made by ${action.actor ?? 'someone unknown'}, ${time(action.at)}. Nothing has been changed yet.`,
    '',
  ];

  const writes = items.filter(
    (item): item is WriteItem => item.kind !== 'ask' && item.kind !== 'note',
  );
  for (const group of groupBy(writes, (item) => [item.kind, item.table, columnOf(item)])) {
    lines.push(`✅ ${describeWrites(group)}`);
    if (options.expand) {
      lines.push(...group.map((item) => `     ${showKey(item.pk)}${describeChange(item)}`));
    }
  }
  for (const group of groupBy(kept, ({ table, column, by }) => [table, column, by.actor])) {
    const [first] = group;
    if (first) {
      const rows = group.reduce((sum, change) => sum + change.rows, 0);
      const when = group.length === 1 ? ` (${time(first.by.at)})` : '';
      lines.push(
        `✅ ${count(rows, first.table)}: ${plain(first.column)} keeps the later change by ${showActor(first.by)}${when}`,
      );
    }
  }

  const asks = new Map(
    items.filter((item): item is AskItem => item.kind === 'ask').map((item) => [item.id, item]),
  );
  for (const group of groups) {
    lines.push(`⚠️  [${group.id}] ${group.title}`, `     ${group.explanation}`);
    const shown = options.expand ? group.itemIds : group.itemIds.slice(0, ROWS_SHOWN);
    for (const id of shown) {
      const ask = asks.get(id);
      if (ask) {
        const when = ask.laterBy.at(-1);
        const suffix = when ? ` (${showActor(when)}, ${time(when.at)})` : '';
        lines.push(
          `     - ${showKey(ask.pk)}${ask.write ? describeChange(ask.write) : ''}${suffix}`,
        );
      }
    }
    const hidden = group.itemIds.length - shown.length;
    if (hidden > 0) {
      lines.push(`     - and ${hidden} more`);
    }
    const choices = group.options.map(
      ({ value, label }) =>
        `${value} = ${label}${value === group.defaultAnswer ? ' (default)' : ''}`,
    );
    lines.push(`     ${choices.join('; ')}`);
  }

  const notes = items.filter((item) => item.kind === 'note');
  for (const group of groupBy(notes, (item) => [item.reason, item.table, item.column ?? ''])) {
    const [first] = group;
    if (first) {
      lines.push(
        `ℹ️  ${NOTES[first.reason](count(group.length, first.table), plain(first.column ?? ''))}`,
      );
    }
  }
  lines.push(...warnings.map(({ message }) => `ℹ️  ${message}`));
  if (items.length === 0) {
    lines.push('There is nothing to undo.');
  }
  return toText(lines);
}

/** Writes the outcome of an undo as text: what changed, what was left, and why. */
export function renderResult(result: ApplyResult): string {
  const { id } = result.plan.action;
  const nothing = 'Nothing was changed.';
  switch (result.status) {
    case 'stale':
      return `Action ${id} was not undone, because something changed after the preview. ${nothing} Look at the new preview and decide again.\n`;
    case 'failed':
      return `Action ${id} was not undone. ${nothing}\n${toText([`Reason: ${result.reason}`])}`;
    case 'unchanged':
      return `There was nothing to write for action ${id}. ${nothing}\n`;
    case 'already_undone':
      return `${result.plan.warnings.map(({ message }) => message).join('\n')} ${nothing}\n`;
    case 'applied':
      break;
  }
  const lines = [`Action ${id} was undone. This undo is action ${result.undoActionId}.`, ''];
  for (const group of groupBy(result.written, (item) => [item.kind, item.table, columnOf(item)])) {
    lines.push(`✅ ${describeWrites(group)}`);
  }
  for (const group of groupBy(result.kept, ({ groupId }) => [groupId])) {
    const question = result.plan.groups.find((candidate) => candidate.id === group[0]?.groupId);
    if (question) {
      const some = group.length < question.itemIds.length ? ` (${group.length} of them)` : '';
      lines.push(`⚠️  Left as it was${some}: ${question.title}`);
    }
  }
  for (const { table, rows } of result.sideEffects) {
    lines.push(`ℹ️  App triggers also changed ${count(rows, table)}`);
  }
  for (const group of groupBy(result.lateCopies, ({ table, column }) => [table, column])) {
    const [first] = group;
    if (first) {
      const shown = group.slice(0, LATE_ROWS_SHOWN).map(({ pk }) => showKey(pk));
      const more = group.length > shown.length ? ` and ${group.length - shown.length} more` : '';
      lines.push(
        `ℹ️  ${count(group.length, first.table)} ${group.length === 1 ? 'was' : 'were'} saved after the preview and may hold a wrong ${plain(first.column)}: ${shown.join(', ')}${more}. Nothing was done with ${group.length === 1 ? 'it' : 'them'}. Check by hand.`,
      );
    }
  }
  return toText(lines);
}

function describeWrites(group: readonly WriteItem[]): string {
  const [first] = group;
  if (!first) {
    return '';
  }
  const rows = count(group.length, first.table);
  switch (first.kind) {
    case 'restore_value':
      return `${rows}: ${plain(first.column)} goes back to the old value`;
    case 'reverse_delta': {
      const column = plain(first.column);
      if (group.length > 1) {
        return `${rows}: ${column} is corrected by the difference, and later changes are kept`;
      }
      const amount = isNegative(first.delta)
        ? `${first.delta.slice(1)} added back`
        : `${first.delta} taken off again`;
      return `${rows}: ${column} has ${amount} (${first.from} becomes ${first.expectedAfter}), and later changes are kept`;
    }
    case 'reinsert_row':
      return `${rows} put back`;
    case 'delete_row':
      return `${rows} added by the action removed again`;
  }
}

function describeChange(write: Write): string {
  switch (write.kind) {
    case 'restore_value':
      return `: now ${showValue(write.from)}, was ${showValue(write.to)}`;
    case 'reverse_delta':
      return `: now ${write.from}, would become ${write.expectedAfter}`;
    default:
      return '';
  }
}

function columnOf(item: PlanItem): string {
  return 'column' in item ? (item.column ?? '') : '';
}

/** `{"id": 7}` becomes "id 7". */
export function showKey(pk: JsonText): string {
  return pk.slice(1, -1).replace(/"((?:[^"\\]|\\.)*)": /g, (_match, name: string) => `${name} `);
}

export function formatTime(at: string, timeZone: string | undefined): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    ...(timeZone === undefined ? {} : { timeZone }),
  }).format(new Date(at));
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
