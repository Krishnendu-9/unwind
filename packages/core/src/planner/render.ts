import type { ApplyResult } from '../apply.js';
import {
  asksById,
  describeNotes,
  describeResult,
  groupKept,
  groupWrites,
  showKey,
  writesOf,
} from './describe.js';
import type { Plan, Write } from './plan-types.js';
import { printable, showActor, showValue } from './words.js';

export interface RenderOptions {
  /** Show every row instead of the first few of each group. */
  expand?: boolean;
  /** Time zone for the times shown, such as `Asia/Kolkata`. Defaults to this computer's. */
  timeZone?: string;
}

const ROWS_SHOWN = 3;

/** Joins lines into text. Nothing inside a line can start another one. */
export function toText(lines: readonly string[]): string {
  return `${lines.map(printable).join('\n')}\n`;
}

/** Writes a plan as the text a person reads before deciding. */
export function renderPlan(plan: Plan, options: RenderOptions = {}): string {
  const { action, groups, items, warnings } = plan;
  const time = (at: string): string => formatTime(at, options.timeZone);
  const lines = [
    `Undo preview for action ${action.id}: ${action.label ?? 'no description'}`,
    `Made by ${action.actor ?? 'someone unknown'}, ${time(action.at)}. Nothing has been changed yet.`,
    '',
  ];

  for (const group of groupWrites(writesOf(plan))) {
    lines.push(`✅ ${group.text}`);
    if (options.expand) {
      for (const item of group.items) {
        lines.push(`     ${showKey(item.pk)}${describeChange(item)}`);
      }
    }
  }
  for (const { text, at } of groupKept(plan)) {
    lines.push(`✅ ${text}${at === null ? '' : ` (${time(at)})`}`);
  }

  const asks = asksById(plan);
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

  for (const note of [...describeNotes(plan), ...warnings.map(({ message }) => message)]) {
    lines.push(`ℹ️  ${note}`);
  }
  if (items.length === 0) {
    lines.push('There is nothing to undo.');
  }
  return toText(lines);
}

/** Writes the outcome of an undo as text: what changed, what was left, and why. */
export function renderResult(result: ApplyResult): string {
  const { status, message, done, left, info } = describeResult(result);
  if (status !== 'applied') {
    return toText([message, ...info]);
  }
  return toText([
    message,
    '',
    ...done.map((line) => `✅ ${line}`),
    ...left.map((line) => `⚠️  Left as it was: ${line}`),
    ...info.map((line) => `ℹ️  ${line}`),
  ]);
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
