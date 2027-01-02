import type { Draft } from './classify.js';
import { showKey } from './describe.js';
import type { FoldedRow } from './fold.js';
import type { AskReason } from './plan-types.js';
import { probeKey, rowKey, type History, type Probe, type Snapshot } from './snapshot.js';
import { canonical, sameValue, toJsonObject, type Cells, type JsonText } from './values.js';
import { plain } from './words.js';

/** Something in the database that a write depends on. */
interface Dependency {
  probe: Probe;
  /**
   * parent: a row with these values must exist.
   * unique: no other row may hold these values.
   * child: no row may still point at the row being deleted.
   */
  role: 'parent' | 'unique' | 'child';
  /** Columns of the matching row that are involved. */
  columns: readonly string[];
  deferrable: boolean;
}

/** The facts the planner still needs. The loader looks each one up. */
export function probesFor(drafts: readonly Draft[], history: History): Probe[] {
  const probes = new Map<string, Probe>();
  for (const dependencies of findDependencies(drafts, history).values()) {
    for (const { probe } of dependencies) {
      const key = probeKey(probe);
      probes.set(key, { ...probe, children: probe.children || probes.get(key)?.children === true });
    }
  }
  return [...probes.values()];
}

type Dependencies = Map<Draft, Dependency[]>;

/** Works out what each write depends on. Done once, before any draft is turned into a question. */
function findDependencies(drafts: readonly Draft[], history: History): Dependencies {
  const byRow = new Map<FoldedRow, Draft[]>();
  for (const draft of drafts) {
    const siblings = byRow.get(draft.row);
    if (siblings) {
      siblings.push(draft);
    } else {
      byRow.set(draft.row, [draft]);
    }
  }
  return new Map(
    drafts.map((draft) => [draft, dependenciesOf(draft, byRow.get(draft.row) ?? [], history)]),
  );
}

function dependenciesOf(draft: Draft, siblings: readonly Draft[], history: History): Dependency[] {
  const { write } = draft;
  const facts = history.tables[draft.table];
  if (!write || !facts || write.kind === 'reverse_delta') {
    return [];
  }
  const found: Dependency[] = [];
  const current = history.currentRows[rowKey(draft.table, draft.pk)] ?? {};
  if (write.kind === 'delete_row') {
    for (const child of Object.values(history.tables)) {
      for (const key of child.foreignKeys.filter(
        ({ parent, exact }) => exact && parent === draft.table,
      )) {
        const values = pick(current, key.parentColumns, key.columns);
        if (values) {
          const probe = { table: child.name, values, nullsEqual: false, children: true };
          found.push({ probe, role: 'child', columns: key.columns, deferrable: false });
        }
      }
    }
    return found;
  }

  const row = write.kind === 'reinsert_row' ? write.row : restoredRow(current, siblings);
  const involved = (columns: readonly string[]): boolean =>
    write.kind === 'reinsert_row' || columns.includes(write.column);
  for (const key of facts.foreignKeys.filter(({ columns, exact }) => exact && involved(columns))) {
    const values = pick(row, key.columns, key.parentColumns);
    const pointsAtItself =
      key.parent === draft.table &&
      key.parentColumns.every((column, i) => sameValue(row[column], row[key.columns[i] ?? '']));
    if (values && !pointsAtItself) {
      found.push({
        probe: { table: key.parent, values, nullsEqual: false, children: false },
        role: 'parent',
        columns: key.parentColumns,
        deferrable: key.deferrable,
      });
    }
  }
  // A row that comes back under a key that is in use was already turned into a question.
  const primary = write.kind === 'restore_value' ? [{ columns: facts.pk, nullsEqual: false }] : [];
  for (const { columns, nullsEqual } of [...primary, ...facts.uniques].filter((unique) =>
    involved(unique.columns),
  )) {
    const values = pick(row, columns, columns, nullsEqual);
    if (values) {
      const probe = { table: draft.table, values, nullsEqual, children: false };
      found.push({ probe, role: 'unique', columns, deferrable: false });
    }
  }
  return found;
}

/** The row as it would look with every value of this action put back. */
function restoredRow(current: Cells, siblings: readonly Draft[]): Cells {
  const row: Record<string, JsonText> = { ...current };
  for (const { write } of siblings) {
    if (write?.kind === 'restore_value') {
      row[write.column] = write.to;
    }
  }
  return row;
}

/** Copies `from` columns into `to` names. Undefined if a value is null, because null matches nothing. */
function pick(
  row: Cells,
  from: readonly string[],
  to: readonly string[],
  allowNull = false,
): Cells | undefined {
  const values: Record<string, JsonText> = {};
  for (const [i, column] of from.entries()) {
    const value = row[column];
    const name = to[i];
    if (value === undefined || name === undefined || (value === 'null' && !allowNull)) {
      return undefined;
    }
    values[name] = value;
  }
  return values;
}

export interface Ordered {
  draft: Draft;
  /** Writes in the same step don't depend on each other. Lower steps run first. */
  step: number;
}

export interface Settled {
  /** Drafts that go ahead, in the order they must run. */
  ordered: Ordered[];
  deferConstraints: boolean;
}

/** Thrown when the answers given can't be carried out together. */
export class InvalidAnswersError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAnswersError';
  }
}

/**
 * Turns every draft that can't go ahead into a question, and puts the rest in an order PostgreSQL
 * accepts. One blocked row can block others, so this repeats until nothing changes.
 */
export function settle(drafts: readonly Draft[], snapshot: Snapshot): Settled {
  const dependencies = findDependencies(drafts, snapshot);
  for (;;) {
    const goingAhead = blockUntilStable(drafts, dependencies, snapshot);
    const { ordered, stuck, deferConstraints } = orderDrafts(goingAhead, dependencies, snapshot);
    if (stuck.length === 0) {
      return { ordered, deferConstraints };
    }
    for (const draft of stuck) {
      block(draft, 'cycle');
    }
  }
}

/** Orders the drafts that go ahead once a person has answered. `chosen` is part of `drafts`. */
export function arrange(
  chosen: readonly Draft[],
  drafts: readonly Draft[],
  snapshot: Snapshot,
): Settled {
  const dependencies = findDependencies(drafts, snapshot);
  const goingAhead = new GoingAhead(chosen);
  const blocked = chosen.find((draft) =>
    blockedBy(draft, dependencies.get(draft) ?? [], goingAhead, snapshot),
  );
  const { stuck, ...settled } = orderDrafts(goingAhead, dependencies, snapshot);
  const problem = blocked ?? stuck[0];
  if (problem) {
    const why = blocked
      ? 'it depends on another row that they leave as it is'
      : 'it and other rows would have to change places, and the database accepts no order for that';
    throw new InvalidAnswersError(
      `The row ${showKey(problem.pk)} of ${plain(problem.table)} can't be put back with these answers, because ${why}`,
    );
  }
  return settled;
}

function block(draft: Draft, reason: AskReason): void {
  draft.ask = reason;
  draft.write = null;
}

function blockUntilStable(
  drafts: readonly Draft[],
  dependencies: Dependencies,
  snapshot: Snapshot,
): GoingAhead {
  for (;;) {
    const possible = new GoingAhead(drafts.filter(({ write }) => write));
    const goingAhead = new GoingAhead(drafts.filter(({ write, ask }) => write && !ask));
    let changed = false;
    for (const draft of drafts) {
      if (!draft.write) {
        continue;
      }
      const needs = dependencies.get(draft) ?? [];
      const reason = blockedBy(draft, needs, possible, snapshot);
      if (reason) {
        block(draft, reason);
        changed = true;
      } else if (!draft.ask && blockedBy(draft, needs, goingAhead, snapshot)) {
        // It can go ahead, but only if a person decides that another row does too.
        draft.ask = 'needs_other_answer';
        changed = true;
      }
    }
    if (!changed) {
      return goingAhead;
    }
  }
}

/** Looks up a set of drafts, assuming that they all go ahead. */
class GoingAhead {
  readonly byRow = new Map<string, Draft[]>();
  readonly #reinserts = new Map<string, Draft[]>();
  readonly #parents = new Map<string, Map<string, Draft>>();

  constructor(drafts: readonly Draft[]) {
    for (const draft of drafts) {
      const key = rowKey(draft.table, draft.pk);
      this.byRow.set(key, [...(this.byRow.get(key) ?? []), draft]);
      if (draft.write?.kind === 'reinsert_row') {
        const list = this.#reinserts.get(draft.table);
        if (list) {
          list.push(draft);
        } else {
          this.#reinserts.set(draft.table, [draft]);
        }
      }
    }
  }

  /** A row this undo puts back that holds the probe's values. */
  reinserted({ table, values }: Probe): Draft | undefined {
    const columns = Object.keys(values);
    const name = JSON.stringify([table, columns]);
    let index = this.#parents.get(name);
    if (!index) {
      index = new Map();
      for (const draft of this.#reinserts.get(table) ?? []) {
        const row = draft.write?.kind === 'reinsert_row' ? draft.write.row : {};
        const key = pick(row, columns, columns);
        if (key) {
          index.set(canonical(toJsonObject(key)), draft);
        }
      }
      this.#parents.set(name, index);
    }
    return index.get(canonical(toJsonObject(values)));
  }

  /** Whether this undo removes the other row, or changes the columns that are in the way. */
  clears({ probe, columns }: Dependency, pk: JsonText): boolean {
    return (this.byRow.get(rowKey(probe.table, pk)) ?? []).some(
      ({ write }) =>
        write?.kind === 'delete_row' ||
        (write?.kind === 'restore_value' && columns.includes(write.column)),
    );
  }
}

function blockedBy(
  draft: Draft,
  dependencies: readonly Dependency[],
  goingAhead: GoingAhead,
  snapshot: Snapshot,
): AskReason | null {
  for (const dependency of dependencies) {
    const others = matchesOf(dependency, draft, snapshot);
    if (dependency.role === 'parent') {
      if (others.length === 0 && !goingAhead.reinserted(dependency.probe)) {
        return 'parent_missing';
      }
    } else if (!others.every((pk) => goingAhead.clears(dependency, pk))) {
      return dependency.role === 'unique' ? 'unique_taken' : 'still_referenced';
    }
  }
  return null;
}

/** Primary keys of the rows that match, other than the row being written. */
function matchesOf({ probe }: Dependency, draft: Draft, snapshot: Snapshot): readonly JsonText[] {
  const matches = snapshot.matches[probeKey(probe)];
  if (!matches) {
    throw new Error(`The snapshot is missing a fact: ${probeKey(probe)}`);
  }
  return probe.table === draft.table ? matches.filter((pk) => !sameValue(pk, draft.pk)) : matches;
}

function orderDrafts(
  goingAhead: GoingAhead,
  dependencies: Dependencies,
  snapshot: Snapshot,
): Settled & { stuck: Draft[] } {
  const strict: Edges = new Map();
  const relaxed: Edges = new Map();
  for (const [key, group] of goingAhead.byRow) {
    const mustFollow = new Set<string>();
    const mustFollowIfDeferred = new Set<string>();
    for (const draft of group) {
      for (const dependency of dependencies.get(draft) ?? []) {
        for (const other of rowsBefore(dependency, draft, goingAhead, snapshot)) {
          mustFollow.add(other);
          if (!dependency.deferrable) {
            mustFollowIfDeferred.add(other);
          }
        }
      }
    }
    mustFollow.delete(key);
    mustFollowIfDeferred.delete(key);
    strict.set(key, mustFollow);
    relaxed.set(key, mustFollowIfDeferred);
  }

  let result = topologicalOrder(strict);
  const deferConstraints = result.stuck.length > 0;
  if (deferConstraints) {
    result = topologicalOrder(relaxed);
  }
  const draftsOf = (key: string): Draft[] => goingAhead.byRow.get(key) ?? [];
  return {
    ordered: result.ordered.flatMap(({ key, step }) =>
      draftsOf(key).map((draft) => ({ draft, step })),
    ),
    stuck: result.stuck.flatMap(draftsOf),
    deferConstraints: deferConstraints && result.stuck.length === 0,
  };
}

/** Rows of this undo that have to be written before `draft`. */
function rowsBefore(
  dependency: Dependency,
  draft: Draft,
  goingAhead: GoingAhead,
  snapshot: Snapshot,
): string[] {
  const others = matchesOf(dependency, draft, snapshot);
  if (dependency.role === 'parent') {
    const parent = others.length === 0 ? goingAhead.reinserted(dependency.probe) : undefined;
    return parent ? [rowKey(parent.table, parent.pk)] : [];
  }
  return others.map((pk) => rowKey(dependency.probe.table, pk));
}

/** For each row, the rows that must come first. */
type Edges = Map<string, Set<string>>;

/** Keeps the original order wherever the dependencies allow it, so the result never varies. */
function topologicalOrder(edges: Edges): {
  ordered: { key: string; step: number }[];
  stuck: string[];
} {
  const waitingFor = new Map<string, number>();
  const followers = new Map<string, string[]>();
  for (const [key, before] of edges) {
    waitingFor.set(key, before.size);
    for (const other of before) {
      const list = followers.get(other);
      if (list) {
        list.push(key);
      } else {
        followers.set(other, [key]);
      }
    }
  }
  const ordered = [...edges.keys()]
    .filter((key) => waitingFor.get(key) === 0)
    .map((key) => ({ key, step: 0 }));
  // `ordered` grows while this runs: each finished row can free others.
  for (const { key, step } of ordered) {
    for (const follower of followers.get(key) ?? []) {
      const left = (waitingFor.get(follower) ?? 0) - 1;
      waitingFor.set(follower, left);
      if (left === 0) {
        ordered.push({ key: follower, step: step + 1 });
      }
    }
  }
  const done = new Set(ordered.map(({ key }) => key));
  return { ordered, stuck: [...edges.keys()].filter((key) => !done.has(key)) };
}
