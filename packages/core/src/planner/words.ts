import type { ActorRef, Answer, AskReason, NoteReason } from './plan-types.js';
import type { ForeignCode } from './snapshot.js';
import type { JsonText } from './values.js';

export const REFUSALS_MISSING =
  'Some reports were not kept, because the app reported too many refusals at that time. More attempts may have been refused because of this action.';

/**
 * Replaces characters that could start a new line, move the cursor or change the reading direction,
 * and those that can't be seen. Labels and values come from the app's users, and must not be able to
 * fake other output.
 */
export function printable(text: string): string {
  return text.replace(
    /[\p{Cc}\u00ad\u061c\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]+/gu,
    ' ',
  );
}

/**
 * Prepares code for a person who has to approve it. Nothing is left out: what can't be seen is written
 * as a number. Lines end where they end for PostgreSQL, where a carriage return alone is enough to
 * end a comment.
 */
export function visibleCode(code: string): { lines: string[]; hidden: boolean } {
  let hidden = false;
  const lines = code.split(/\r\n|\r|\n/).map((line) =>
    line
      .replaceAll('\t', '    ')
      .replace(/(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/gu, (letter) => {
        hidden = true;
        return `\\u{${(letter.codePointAt(0) ?? 0).toString(16)}}`;
      }),
  );
  return { lines, hidden };
}

/** Says whose code is in the way, and what to do about it. */
export function describeForeignCode(code: readonly ForeignCode[]): string {
  const owners = [...new Set(code.map(({ owner }) => owner))].sort().join(', ');
  const names = [...new Set(code.map(({ name }) => name))].sort().join(', ');
  return `This would run code of ${owners} with the rights of whoever undoes, and nobody has approved it: ${names}. A member of unwind_owner can look at it with: unwind trust`;
}

/** Turns a table or column name into words: `public.order_items` becomes "order items". */
export function plain(name: string): string {
  const last = /^(?:(?:"(?:[^"]|"")*"|[^."]+)\.)*(?:"((?:[^"]|"")*)"|([^."]+))$/.exec(name);
  return (last?.[1]?.replaceAll('""', '"') ?? last?.[2] ?? name).replaceAll('_', ' ');
}

/** "1 product", "398 products". Names that aren't plural get "rows" instead of a guess. */
export function count(n: number, table: string): string {
  const name = plain(table);
  if (!/[^s]s$/.test(name)) {
    return `${n} ${name} ${n === 1 ? 'row' : 'rows'}`;
  }
  if (n !== 1) {
    return `${n} ${name}`;
  }
  const singular = name.endsWith('ies')
    ? `${name.slice(0, -3)}y`
    : name.replace(/(?<=ss|x|ch|sh)es$|s$/, '');
  return `1 ${singular}`;
}

export function showValue(value: JsonText): string {
  if (value === 'null') {
    return 'empty';
  }
  return value.startsWith('"') ? `"${String(JSON.parse(value))}"` : value;
}

export function showActor(by: ActorRef): string {
  return by.actor ?? 'someone unknown';
}

/** "priya", "priya and ben", "priya, ben and 3 others". */
export function showActors(by: readonly ActorRef[]): string {
  const names = [...new Set(by.map(showActor))];
  if (names.length > 3) {
    return `${names.slice(0, 2).join(', ')} and ${names.length - 2} others`;
  }
  const last = names.pop() ?? 'someone unknown';
  return names.length > 0 ? `${names.join(', ')} and ${last}` : last;
}

interface QuestionWords {
  title: (rows: string, column: string, who: string) => string;
  explanation: string;
  keep: string;
  restore: string;
}

const RESTORE_VALUE = { keep: 'Keep the value it has now', restore: 'Put back the old value' };
const REINSERT = { keep: 'Leave it deleted', restore: 'Put the row back' };

export const QUESTIONS: Record<AskReason, QuestionWords> = {
  changed_later: {
    title: (rows, column, who) => `${rows}: ${column} was set again later by ${who}`,
    explanation:
      'The later change was made while the value was wrong, so it may be deliberate or may be based on the mistake.',
    keep: 'Keep the later value',
    restore: 'Put back the value from before the mistake',
  },
  changed_unrecorded: {
    title: (rows, column) =>
      `${rows}: ${column || 'the row'} was changed later, and Unwind has no record of it`,
    explanation: 'Something changed this while Unwind was not watching.',
    ...RESTORE_VALUE,
  },
  same_as_before: {
    title: (rows, column, who) =>
      `${rows}: ${column} was changed later by ${who}, and is the same as before the mistake`,
    explanation:
      'If someone typed the right value in, nothing is wrong. If it was worked out from the wrong value, such as 50% off, it may need correcting by hand.',
    ...RESTORE_VALUE,
  },
  below_minimum: {
    title: (rows, column) => `${rows}: ${column} would go below its minimum`,
    explanation: 'Some of what the action added has already been used.',
    keep: 'Leave it as it is',
    restore: 'Reverse it anyway',
  },
  not_a_number: {
    title: (rows, column) => `${rows}: ${column} is empty, so it cannot be counted back`,
    explanation: 'A counter is reversed by adding or subtracting, which needs a number.',
    ...RESTORE_VALUE,
  },
  copied_value: {
    title: (rows, column) => `${rows} copied the wrong value into ${column}`,
    explanation: 'These were saved after the mistake and still hold the wrong value.',
    keep: 'Leave them as they are',
    restore: 'Change them to the value from before the mistake',
  },
  copied_after_change: {
    title: (rows, column) =>
      `${rows}: ${column} was copied after the wrong value had changed again`,
    explanation:
      'The copied value is not the original mistake, but it may be based on it. Check a few before you decide.',
    keep: 'Leave them as they are',
    restore: 'Change them to the value from before the mistake',
  },
  copy_same_as_before: {
    title: (rows, column) =>
      `${rows}: ${column} is the same as before the mistake, but may be based on the wrong value`,
    explanation:
      'It was copied after the mistake, and the original or the copy was changed again. If it is wrong, it needs correcting by hand.',
    keep: 'Leave them as they are',
    restore: 'Change them to the value from before the mistake',
  },
  key_changed: {
    title: (rows, column) => `${rows}: the action changed ${column}, which identifies the row`,
    explanation: 'Other rows, links or systems may already use the new value.',
    ...RESTORE_VALUE,
  },
  key_taken: {
    title: (rows) => `${rows} cannot be put back, because another row now uses the same key`,
    explanation: 'Unwind will not replace the newer row.',
    ...REINSERT,
  },
  unique_taken: {
    title: (rows, column) =>
      `${rows} cannot be put back, because another row now uses the same ${column || 'unique value'}`,
    explanation:
      'Change or remove the other row first if you want this one back, then make a new preview.',
    keep: 'Leave it as it is',
    restore: 'Put it back',
  },
  parent_missing: {
    title: (rows) => `${rows} cannot be put back, because something they belong to is missing`,
    explanation: 'The row they point to no longer exists and is not being put back by this undo.',
    keep: 'Leave it as it is',
    restore: 'Put it back',
  },
  cycle: {
    title: (rows) => `${rows} depend on each other in a circle`,
    explanation: 'Unwind cannot put these back in any order that the database accepts.',
    keep: 'Leave them as they are',
    restore: 'Put them back',
  },
  recreated_later: {
    title: (rows, _column, who) => `${rows}: created and deleted again later by ${who}`,
    explanation: 'The later delete may have been deliberate.',
    ...REINSERT,
  },
  changed_after_insert: {
    title: (rows, _column, who) => `${rows} added by the action, then changed by ${who}`,
    explanation: 'Removing it would also remove that later work.',
    keep: 'Keep it',
    restore: 'Remove it',
  },
  still_referenced: {
    title: (rows) => `${rows} added by the action, and now used by other rows`,
    explanation: 'Unwind will not remove a row that other rows point to.',
    keep: 'Keep it',
    restore: 'Remove it',
  },
  needs_other_answer: {
    title: (rows) => `${rows} can only be put back together with another row you are asked about`,
    explanation: 'Choose to restore both, or neither.',
    keep: 'Leave it as it is',
    restore: 'Put it back',
  },
  not_recorded: {
    title: (rows, column) =>
      column
        ? `${rows}: ${column} was changed, but its old value is not in the log`
        : `${rows}: some of the values are not in the log`,
    explanation:
      'A rule keeps such values out of the log, or they could not be stored there. If it matters, correct it by hand.',
    keep: 'Leave it as it is',
    restore: 'Put the row back without them',
  },
  schema_changed: {
    title: (rows, column) =>
      `${rows}: the table was altered after the action${column ? ` (${column})` : ''}`,
    explanation: 'Changes made around that time may be missing from the log.',
    keep: 'Leave it as it is',
    restore: 'Undo it anyway',
  },
};

export function optionLabels(
  reason: AskReason,
  possible: boolean,
): { value: Answer; label: string }[] {
  const { keep, restore } = QUESTIONS[reason];
  const options: { value: Answer; label: string }[] = [{ value: 'keep', label: keep }];
  return possible ? [...options, { value: 'restore', label: restore }] : options;
}

export const NOTES: Record<NoteReason, (rows: string, column: string) => string> = {
  already_back: (rows) => `${rows} already back, nothing to do`,
  already_deleted: (rows) => `${rows} added by the action, already deleted since`,
  deleted_later: (rows) => `${rows} deleted since, so there is no value to put back`,
  key_changed_later: (rows) => `${rows} left alone, because the row's key was changed later`,
  not_tracked: (rows) => `${rows} left alone, because the table is no longer tracked`,
  unclear_history: (rows) => `${rows} left alone, because the log for them is not clear`,
};
