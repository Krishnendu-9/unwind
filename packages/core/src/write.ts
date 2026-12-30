import pg, { type PoolClient } from 'pg';
import { RowStore, sameColumns } from './loader/rows.js';
import type { WriteItem } from './planner/plan-types.js';
import { rowKey, type Rule, type Snapshot, type TableFacts } from './planner/snapshot.js';
import { sameValue, toJsonObject, type Cells, type JsonText } from './planner/values.js';

/** Thrown when the database doesn't hold what the undo wrote. The transaction must roll back. */
export class UnexpectedResultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnexpectedResultError';
  }
}

interface RowUpdate {
  kind: 'update';
  table: string;
  pk: JsonText;
  /** Columns that get a fixed value. */
  values: Record<string, JsonText>;
  /** Columns that a difference is subtracted from. */
  deltas: Record<string, JsonText>;
  /** What every written column should hold afterwards. */
  expected: Record<string, JsonText>;
}

type RowWrite = RowUpdate | Extract<WriteItem, { kind: 'reinsert_row' | 'delete_row' }>;

/** Carries out the writes in order. `beforeEach` runs before each statement. */
export async function carryOut(
  tx: PoolClient,
  writes: readonly WriteItem[],
  tables: Readonly<Record<string, TableFacts>>,
  beforeEach: () => Promise<void>,
): Promise<void> {
  for (const batch of batchWrites(writes)) {
    await beforeEach();
    const { table = '' } = batch[0] ?? {};
    const written = await runBatch(tx, table, tables[table]?.pk ?? [], batch);
    if (written !== batch.length) {
      throw new UnexpectedResultError(
        `Only ${written} of ${batch.length} rows in ${table} could be written. A trigger or a security policy may have skipped the others.`,
      );
    }
  }
}

/**
 * Groups rows that can share one statement. Rows in different steps never do: PostgreSQL chooses
 * the order of the rows inside a statement, and checks a unique value after each one.
 */
export function batchWrites(writes: readonly WriteItem[]): RowWrite[][] {
  const batches = new Map<string, RowWrite[]>();
  for (const [step, row] of mergeColumns(writes)) {
    const columns =
      row.kind === 'update'
        ? [Object.keys(row.values), Object.keys(row.deltas)]
        : row.kind === 'reinsert_row'
          ? Object.keys(row.row)
          : [];
    const key = JSON.stringify([step, row.kind, row.table, columns]);
    const batch = batches.get(key);
    if (batch) {
      batch.push(row);
    } else {
      batches.set(key, [row]);
    }
  }
  return [...batches.values()];
}

/** Joins the updates of one row, because a check such as `start < end` may cover several columns. */
function mergeColumns(writes: readonly WriteItem[]): [step: number, row: RowWrite][] {
  const rows: [number, RowWrite][] = [];
  const updates = new Map<string, RowUpdate>();
  for (const write of writes) {
    if (write.kind === 'reinsert_row' || write.kind === 'delete_row') {
      rows.push([write.step, write]);
      continue;
    }
    const key = rowKey(write.table, write.pk);
    let update = updates.get(key);
    if (!update) {
      update = {
        kind: 'update',
        table: write.table,
        pk: write.pk,
        values: {},
        deltas: {},
        expected: {},
      };
      updates.set(key, update);
      rows.push([write.step, update]);
    }
    if (write.kind === 'restore_value') {
      update.values[write.column] = write.to;
      update.expected[write.column] = write.to;
    } else {
      update.deltas[write.column] = write.delta;
      update.expected[write.column] = write.expectedAfter;
    }
  }
  return rows;
}

/** Runs one statement for rows of the same shape, and returns how many rows it wrote. */
async function runBatch(
  tx: PoolClient,
  table: string,
  pk: readonly string[],
  batch: readonly RowWrite[],
): Promise<number> {
  const [first] = batch;
  const keys = batch.map((row) => row.pk);
  const quote = (name: string): string => pg.escapeIdentifier(name);
  let result: pg.QueryResult;
  if (first?.kind === 'reinsert_row') {
    const columns = Object.keys(first.row).map(quote);
    const values = columns.map((column) => `"unwind new".${column}`);
    result = await tx.query(
      `insert into ${table} (${columns.join(', ')}) overriding system value
       select ${values.join(', ')}
       from unnest($1::text[]) with ordinality wanted (cells, n)
       cross join lateral jsonb_populate_record(null::${table}, wanted.cells::jsonb) "unwind new"
       order by wanted.n`,
      [batch.map((row) => (row.kind === 'reinsert_row' ? toJsonObject(row.row) : '{}'))],
    );
  } else if (first?.kind === 'update') {
    const updates = batch.filter((row) => row.kind === 'update');
    const deltas = Object.keys(first.deltas);
    const assignments = [
      ...Object.keys(first.values).map((name) => `${quote(name)} = "unwind new".${quote(name)}`),
      ...deltas.map(
        (name, i) => `${quote(name)} = "unwind row".${quote(name)} - "unwind wanted".delta_${i}`,
      ),
    ];
    const arrays = ['$1::text[]', '$2::text[]', ...deltas.map((_, i) => `$${i + 3}::numeric[]`)];
    const names = ['pk', 'cells', ...deltas.map((_, i) => `delta_${i}`)];
    result = await tx.query(
      `update ${table} "unwind row" set ${assignments.join(', ')}
       from unnest(${arrays.join(', ')}) "unwind wanted" (${names.join(', ')})
       cross join lateral jsonb_populate_record(null::${table}, "unwind wanted".pk::jsonb) "unwind key"
       cross join lateral jsonb_populate_record(null::${table}, "unwind wanted".cells::jsonb) "unwind new"
       where ${sameColumns(pk, false)}`,
      [
        keys,
        updates.map(({ values }) => toJsonObject(values)),
        ...deltas.map((name) => updates.map((row) => row.deltas[name])),
      ],
    );
  } else {
    result = await tx.query(
      `delete from ${table} "unwind row"
       using unnest($1::text[]) "unwind wanted" (pk)
       cross join lateral jsonb_populate_record(null::${table}, "unwind wanted".pk::jsonb) "unwind key"
       where ${sameColumns(pk, false)}`,
      [keys],
    );
  }
  return result.rowCount ?? 0;
}

/**
 * Reads every written row again and compares it with the plan. An app trigger can change a value
 * while the undo runs, for example by also adjusting the stock when an order is put back.
 */
export async function verify(
  tx: PoolClient,
  writes: readonly WriteItem[],
  snapshot: Snapshot,
): Promise<void> {
  const expected: { table: string; pk: JsonText; cells: Cells | null }[] = [];
  for (const [, row] of mergeColumns(writes)) {
    if (row.kind === 'delete_row') {
      expected.push({ table: row.table, pk: row.pk, cells: null });
    } else if (row.kind === 'reinsert_row') {
      expected.push({ table: row.table, pk: row.pk, cells: row.row });
    } else {
      expected.push({ table: row.table, pk: keyAfter(row, snapshot), cells: row.expected });
    }
  }

  const rows = new RowStore(tx, snapshot.tables);
  await rows.load(expected);
  // Another row of this undo can get the key of a deleted one.
  const inUse = new Set(
    expected.filter(({ cells }) => cells).map(({ table, pk }) => rowKey(table, pk)),
  );
  for (const { table, pk, cells } of expected) {
    const found = rows.found[rowKey(table, pk)];
    if (!cells && inUse.has(rowKey(table, pk))) {
      continue;
    }
    if (!cells || !found) {
      if (cells || found) {
        throw new UnexpectedResultError(
          `${table} ${pk} ${found ? 'was deleted, but it is still there' : 'was written, but it is not there'}. An app trigger may have changed it.`,
        );
      }
      continue;
    }
    for (const [column, value] of Object.entries(cells)) {
      if (!sameValue(found[column], value) && !isIgnored(snapshot.rules, table, column)) {
        throw new UnexpectedResultError(
          `${column} of ${table} ${pk} should be ${value} but is ${found[column] ?? 'missing'}. An app trigger may have changed it. If that's expected, add an ignore rule for the column.`,
        );
      }
    }
  }
}

/** The row's key after the update, which differs if the undo put an old key back. */
function keyAfter(row: RowUpdate, snapshot: Snapshot): JsonText {
  const pk = snapshot.tables[row.table]?.pk ?? [];
  if (!pk.some((column) => column in row.values)) {
    return row.pk;
  }
  const current = snapshot.currentRows[rowKey(row.table, row.pk)] ?? {};
  return toJsonObject(
    Object.fromEntries(
      pk.map((column) => [column, row.values[column] ?? current[column] ?? 'null']),
    ),
  );
}

function isIgnored(rules: readonly Rule[], table: string, column: string): boolean {
  return rules.some(
    (rule) => rule.kind === 'ignore' && rule.table === table && rule.column === column,
  );
}
