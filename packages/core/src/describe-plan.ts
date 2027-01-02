import type { Pool, PoolClient } from 'pg';
import { loadTableFacts } from './catalog.js';
import type { Access } from './loader/access.js';
import { RowStore, type RowRef } from './loader/rows.js';
import { getAction } from './log.js';
import {
  describePreview,
  nameIn,
  rowNames,
  type NameOf,
  type PreviewView,
} from './planner/describe.js';
import type { Plan } from './planner/plan-types.js';
import { rowKey } from './planner/snapshot.js';
import { without } from './planner/fold.js';
import { toJsonObject, type Cells } from './planner/values.js';
import { inTransaction, type TimeLimits } from './transaction.js';

/**
 * Puts a plan into words, and finds out what people call the rows in it. Names only help to
 * recognise a row. Nothing is decided by them, so they are read after the plan was made.
 */
export async function describePlan(
  pool: Pool,
  undo: Plan,
  { maxRows = Infinity, ...limits }: { maxRows?: number } & TimeLimits & Access = {},
): Promise<PreviewView> {
  // The first round only finds out which rows are shown. A plan can have many more.
  const shown: RowRef[] = [];
  const collect: NameOf = (table, pk) => {
    shown.push({ table, pk });
    return undefined;
  };
  describePreview(undo, { names: collect, maxRows });
  const names = await findNames(pool, undo.action.id, shown, limits);
  return describePreview(undo, { names, maxRows });
}

/**
 * A row without a name of its own, such as an order, is named after the rows that it belongs to:
 * "asha@example.test, Red shoe".
 */
async function findNames(
  pool: Pool,
  actionId: number,
  shown: readonly RowRef[],
  limits: TimeLimits & Access,
): Promise<NameOf> {
  const { rows } = await getAction(pool, actionId, limits);
  // If the mistake renamed or deleted something, people know it by its old name.
  const logged = rowNames(rows);
  const unnamed = shown.filter(({ table, pk }) => logged(table, pk) === undefined);
  if (unnamed.length === 0) {
    return logged;
  }
  const loggedCells = new Map(
    rows.map(({ table, pk, before, after }) => [rowKey(table, pk), before ?? after]),
  );
  return inTransaction(
    pool,
    async (tx) => {
      const facts = await loadReadableTables(
        tx,
        [...new Set(unnamed.map(({ table }) => table))],
        limits,
      );
      const current = new RowStore(tx, facts);
      await current.load(unnamed);
      const ownName: NameOf = (table, pk) => {
        const hidden = (facts[table]?.columns ?? []).filter(({ redacted }) => redacted);
        const cells = current.found[rowKey(table, pk)] ?? {};
        return (
          logged(table, pk) ??
          nameIn(
            without(
              cells,
              hidden.map(({ name }) => name),
            ),
          )
        );
      };

      const parentsOf = ({ table, pk }: RowRef): RowRef[] => {
        const key = rowKey(table, pk);
        const cells: Cells = loggedCells.get(key) ?? current.found[key] ?? {};
        return (facts[table]?.foreignKeys ?? []).flatMap(({ parent, columns, parentColumns }) => {
          const values = Object.fromEntries(
            parentColumns.map((name, n) => [name, cells[columns[n] ?? ''] ?? 'null']),
          );
          const parentKey = facts[parent]?.pk ?? [];
          const complete =
            parentKey.length === parentColumns.length &&
            parentKey.every((name) => (values[name] ?? 'null') !== 'null');
          // A row that points to its own table, like an employee to a manager, isn't named after it.
          return complete && parent !== table ? [{ table: parent, pk: toJsonObject(values) }] : [];
        });
      };
      await current.load(unnamed.flatMap(parentsOf));

      return (table, pk) => {
        const own = ownName(table, pk);
        if (own !== undefined) {
          return own;
        }
        const names = parentsOf({ table, pk }).flatMap((ref) => ownName(ref.table, ref.pk) ?? []);
        return names.length > 0 ? [...new Set(names)].join(', ') : undefined;
      };
    },
    'isolation level repeatable read read only',
    limits,
  );
}

/** What is known about these tables and their neighbours, without those the user may not read. */
async function loadReadableTables(
  tx: PoolClient,
  names: readonly string[],
  { tables }: Access,
): ReturnType<typeof loadTableFacts> {
  const facts = await loadTableFacts(tx, names);
  const { rows } = await tx.query<{ name: string }>(
    `select name from unnest($1::text[]) name
     where has_table_privilege(to_regclass(name), 'select')`,
    [Object.keys(facts)],
  );
  const readable = new Set(rows.map(({ name }) => name));
  return Object.fromEntries(
    Object.entries(facts).filter(
      ([name, { hidesRows, foreignCode }]) =>
        (tables?.includes(name) ?? true) &&
        readable.has(name) &&
        !hidesRows &&
        !foreignCode.some(({ onRead }) => onRead),
    ),
  );
}
