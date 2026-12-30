import type { Classified } from './classify.js';
import { netChangedColumns, type FoldedRow } from './fold.js';
import type { PlanItem, Warning } from './plan-types.js';
import type { Refusal, Snapshot } from './snapshot.js';
import { describeForeignCode, REFUSALS_MISSING } from './words.js';

type Add = (kind: Warning['kind'], message: string) => void;

/** What a person should know before the undo. The order is part of the plan's fingerprint. */
export function findWarnings(
  snapshot: Snapshot,
  rows: readonly FoldedRow[],
  classified: Classified,
  items: readonly PlanItem[],
): Warning[] {
  const warnings: Warning[] = [];
  const add: Add = (kind, message) => {
    warnings.push({ kind, message });
  };
  warnAboutValues(add, classified);
  warnAboutWrites(add, snapshot, items);
  warnAboutDeletedRows(add, snapshot, rows);
  warnAboutTheLog(add, snapshot);
  warnAboutRules(add, snapshot, rows);
  return warnings;
}

function names(values: Iterable<string>): string {
  return [...new Set(values)]
    .map((name) => name.replace(/\bpublic\./g, ''))
    .sort()
    .join(', ');
}

function warnAboutValues(add: Add, classified: Classified): void {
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
}

/** What happens when the undo writes, or would if every question is answered with "put it back". */
function warnAboutWrites(add: Add, snapshot: Snapshot, items: readonly PlanItem[]): void {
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
}

function warnAboutDeletedRows(add: Add, snapshot: Snapshot, rows: readonly FoldedRow[]): void {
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
}

/** What the log may not know. */
function warnAboutTheLog(add: Add, snapshot: Snapshot): void {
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
}

function warnAboutRules(add: Add, snapshot: Snapshot, rows: readonly FoldedRow[]): void {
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
