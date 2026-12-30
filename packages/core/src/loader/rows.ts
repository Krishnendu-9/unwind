import pg, { type PoolClient } from 'pg';
import { probeKey, rowKey, type Probe, type TableFacts } from '../planner/snapshot.js';
import { toJsonObject, type Cells, type JsonText } from '../planner/values.js';
import { assertReadable } from './limits.js';

export interface RowRef {
  table: string;
  pk: JsonText;
}

/** Reads current rows and remembers them by `rowKey`. */
export class RowStore {
  readonly found: Record<string, Cells> = {};
  readonly #tx: PoolClient;
  readonly #tables: Readonly<Record<string, TableFacts>>;

  constructor(tx: PoolClient, tables: Readonly<Record<string, TableFacts>>) {
    this.#tx = tx;
    this.#tables = tables;
  }

  async load(refs: readonly RowRef[]): Promise<void> {
    for (const [table, pks] of groupByTable(uniqueRefs(refs))) {
      const facts = this.#tables[table];
      if (!facts || facts.pk.length === 0) {
        continue;
      }
      assertReadable(facts);
      const { rows } = await this.#tx.query<{ pk: JsonText; cells: Cells }>(
        `select wanted.pk, unwind.current_cells("unwind row".*) as cells
         from unnest($1::text[]) wanted (pk)
         cross join lateral jsonb_populate_record(null::${table}, wanted.pk::jsonb) "unwind key"
         join ${table} "unwind row" on ${sameColumns(facts.pk, false)}`,
        [pks],
      );
      for (const { pk, cells } of rows) {
        this.found[rowKey(table, pk)] = cells;
      }
    }
  }
}

/** Compares columns of "unwind row" and "unwind key". Table names from the catalog are quoted. */
export function sameColumns(columns: readonly string[], nullsEqual: boolean): string {
  const operator = nullsEqual ? 'is not distinct from' : '=';
  return columns
    .map((column) => {
      const name = pg.escapeIdentifier(column);
      return `"unwind row".${name} ${operator} "unwind key".${name}`;
    })
    .join(' and ');
}

/** For each probe, finds the primary keys of the rows that hold its values. */
export async function lookUp(
  tx: PoolClient,
  probes: readonly Probe[],
  tables: Readonly<Record<string, TableFacts>>,
): Promise<Record<string, JsonText[]>> {
  const matches: Record<string, JsonText[]> = {};
  const batches = new Map<string, Probe[]>();
  for (const probe of probes) {
    matches[probeKey(probe)] = [];
    const shape = JSON.stringify([probe.table, Object.keys(probe.values), probe.nullsEqual]);
    const batch = batches.get(shape);
    if (batch) {
      batch.push(probe);
    } else {
      batches.set(shape, [probe]);
    }
  }
  for (const batch of batches.values()) {
    const [first] = batch;
    if (!first) {
      continue;
    }
    const { table, nullsEqual } = first;
    const facts = tables[table];
    if (facts) {
      assertReadable(facts);
    }
    const key = facts?.pk ?? [];
    // Only the key is turned into jsonb. The other columns may hold something that jsonb can't.
    const keyValues = key.map((name) => `to_jsonb("unwind row".${pg.escapeIdentifier(name)})`);
    const { rows } = await tx.query<{ n: number; pk: JsonText }>(
      `select wanted.n::int as n, coalesce((
         select jsonb_object_agg(name, value)
         from unnest($2::text[], array[${keyValues.join(', ')}]::jsonb[]) k (name, value)
       ), '{}')::text as pk
       from unnest($1::text[]) with ordinality wanted (cells, n)
       cross join lateral jsonb_populate_record(null::${table}, wanted.cells::jsonb) "unwind key"
       join ${table} "unwind row" on ${sameColumns(Object.keys(first.values), nullsEqual)}
       order by 1, 2`,
      [batch.map(({ values }) => toJsonObject(values)), key],
    );
    for (const { n, pk } of rows) {
      const probe = batch[n - 1];
      if (probe) {
        matches[probeKey(probe)]?.push(pk);
      }
    }
  }
  return matches;
}

export function uniqueRefs(refs: readonly RowRef[]): RowRef[] {
  return [...new Map(refs.map((ref) => [rowKey(ref.table, ref.pk), ref])).values()];
}

function groupByTable(refs: readonly RowRef[]): Map<string, JsonText[]> {
  const groups = new Map<string, JsonText[]>();
  for (const { table, pk } of refs) {
    const list = groups.get(table);
    if (list) {
      list.push(pk);
    } else {
      groups.set(table, [pk]);
    }
  }
  return groups;
}
