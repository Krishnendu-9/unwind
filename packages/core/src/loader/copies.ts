import type { PoolClient } from 'pg';
import { foldChanges, netChangedColumns } from '../planner/fold.js';
import {
  cellKey,
  rowKey,
  type LoggedChange,
  type Rule,
  type WrittenCopy,
} from '../planner/snapshot.js';
import { toJsonObject, type Cells, type JsonText } from '../planner/values.js';
import { assertSeen } from './access.js';
import { assertNotTooMany, rowsToRead, type ReadLimits } from './limits.js';
import type { RowStore } from './rows.js';

interface CopySource {
  table: string;
  pk: JsonText;
  column: string;
  since: number;
  cells: Cells;
}

/**
 * Finds rows written after the action that match a copy rule for a value the action changed. Then
 * looks for copies of those copies, until there are no more.
 */
export async function loadCopies(
  tx: PoolClient,
  actionId: number,
  changes: readonly LoggedChange[],
  rules: readonly Rule[],
  rows: RowStore,
  limits: ReadLimits,
): Promise<WrittenCopy[]> {
  let sources: CopySource[] = foldChanges(changes).flatMap((row) =>
    netChangedColumns(row).map((column) => ({
      table: row.table,
      pk: row.currentPk,
      column,
      since: row.firstChangeId,
      cells: row.after ?? {},
    })),
  );
  const seen = new Set(sources.map(({ table, pk, column }) => cellKey(table, pk, column)));
  let copies: WrittenCopy[] = [];
  while (sources.length > 0) {
    const found: WrittenCopy[] = [];
    for (const rule of rules.filter(({ kind }) => kind === 'copy')) {
      const matching = sources.filter(
        ({ table, column }) => table === rule.sourceTable && column === rule.sourceColumn,
      );
      for (const copy of await findCopies(tx, actionId, rule, matching, limits)) {
        const key = cellKey(copy.table, copy.pk, copy.column);
        if (!seen.has(key)) {
          seen.add(key);
          found.push(copy);
        }
      }
    }
    assertSeen(
      found.map(({ table }) => table),
      limits,
    );
    assertNotTooMany([...copies, ...found], actionId, limits);
    await rows.load(found);
    copies = [...copies, ...found];
    sources = found.map(({ table, pk, column, firstWriteId }) => ({
      table,
      pk,
      column,
      since: firstWriteId,
      cells: rows.found[rowKey(table, pk)] ?? {},
    }));
  }
  return copies;
}

async function findCopies(
  tx: PoolClient,
  actionId: number,
  rule: Rule,
  sources: readonly CopySource[],
  limits: ReadLimits,
): Promise<WrittenCopy[]> {
  const join = Object.entries(rule.join ?? {});
  const wanted = sources.flatMap((source) => {
    const values = join.map(([column, from]) => [column, source.cells[from] ?? 'null'] as const);
    return values.length === 0 || values.some(([, value]) => value === 'null')
      ? []
      : [{ source, key: toJsonObject(Object.fromEntries(values)) }];
  });
  if (wanted.length === 0) {
    return [];
  }
  const { rows } = await tx.query<{ n: number; pk: JsonText; first: string; last: string }>(
    `with written as materialized (
       select c.id, coalesce(c.new_pk, c.pk) as pk, (
         select jsonb_object_agg(name, c.new_row -> name) from unnest($3::text[]) name
       ) as key
       from unwind.change c
       where c.table_name = $4 and c.action_id <> $5 and c.op <> 'D'
         and c.id > $8
         and (c.op = 'I' or $6 = any (c.changed_cols) or exists (
           select from unwind.targeted_column t
           where t.action_id = c.action_id and t.table_name = c.table_name and t.column_name = $6))
     )
     select wanted.n::int as n, w.pk::text as pk, min(w.id) as first, max(w.id) as last
     from unnest($1::text[], $2::bigint[]) with ordinality wanted (key, since, n)
     join written w on w.key = wanted.key::jsonb and w.id > wanted.since
     group by wanted.n, w.pk
     order by min(w.id)
     limit $7`,
    [
      wanted.map(({ key }) => key),
      wanted.map(({ source }) => source.since),
      join.map(([column]) => column),
      rule.table,
      actionId,
      rule.column,
      rowsToRead(limits),
      // As a value of its own. From a subquery, PostgreSQL can't tell that it is near the end of the
      // log, and would read every entry about this table.
      wanted.reduce((first, { source }) => Math.min(first, source.since), Infinity),
    ],
  );
  assertNotTooMany(rows, actionId, limits);
  return rows.flatMap(({ n, pk, first, last }) => {
    const source = wanted[n - 1]?.source;
    return source
      ? [
          {
            table: rule.table,
            pk,
            column: rule.column,
            firstWriteId: Number(first),
            lastWriteId: Number(last),
            source: {
              table: source.table,
              pk: source.pk,
              column: source.column,
              since: source.since,
            },
          },
        ]
      : [];
  });
}
