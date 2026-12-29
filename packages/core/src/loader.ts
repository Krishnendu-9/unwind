import pg, { type PoolClient } from 'pg';
import { loadTableFacts } from './catalog.js';
import { foldChanges, netChangedColumns } from './planner/fold.js';
import { neededProbes } from './planner/plan.js';
import {
  cellKey,
  probeKey,
  rowKey,
  type ActionInfo,
  type Erasure,
  type ForeignCode,
  type History,
  type LaterChange,
  type LoggedChange,
  type Probe,
  type Refusal,
  type Rule,
  type Snapshot,
  type TableFacts,
  type UncoveredEvent,
  type UndoHistory,
  type WrittenCopy,
} from './planner/snapshot.js';
import { toJsonObject, type Cells, type JsonText } from './planner/values.js';
import { describeForeignCode } from './planner/words.js';
import { listApprovedRules } from './rules.js';

export class ActionNotFoundError extends Error {
  constructor(actionId: number) {
    super(`There is no action ${actionId}`);
    this.name = 'ActionNotFoundError';
  }
}

/** With row-level security, a row that is hidden from the user looks like a deleted one. */
export class HiddenRowsError extends Error {
  constructor(table: string) {
    super(
      `Row-level security on ${table} can hide rows from this database user, and Unwind can't tell a hidden row from a deleted one. Give the user a policy with using (true) for reading and updating, or BYPASSRLS`,
    );
    this.name = 'HiddenRowsError';
  }
}

/** Thrown instead of running code that belongs to someone who would gain our rights by it. */
export class UntrustedCodeError extends Error {
  constructor(code: readonly ForeignCode[]) {
    super(describeForeignCode(code));
    this.name = 'UntrustedCodeError';
  }
}

/** What a program that works for several people at once can afford for one of them. */
export interface ReadLimits {
  /**
   * The most rows to read of each kind: rows the action changed, later changes to them, and copies.
   * All of them have to fit into memory.
   */
  maxRows?: number;
}

/** Thrown before more rows are read than `maxRows` allows. */
export class TooManyRowsError extends Error {
  constructor(actionId: number, maxRows: number) {
    super(
      `Action ${actionId} involves more than ${maxRows} rows, which is too many to handle here. The command line has no limit: unwind plan ${actionId}`,
    );
    this.name = 'TooManyRowsError';
  }
}

/** Refuses to read a table if that alone would run someone else's code. */
export function assertReadable({ name, hidesRows, foreignCode }: TableFacts): void {
  if (hidesRows) {
    throw new HiddenRowsError(name);
  }
  const runs = foreignCode.filter(({ onRead }) => onRead);
  if (runs.length > 0) {
    throw new UntrustedCodeError(runs);
  }
}

/**
 * Reads everything the planner needs to decide about one action. All of the planner's database
 * reads are in this file and catalog.ts. The caller provides the transaction.
 */
export async function loadSnapshot(
  tx: PoolClient,
  actionId: number,
  limits: ReadLimits = {},
): Promise<Snapshot> {
  await matchCaptureFormats(tx);
  const action = (await loadActions(tx, [actionId]))[actionId];
  if (!action) {
    throw new ActionNotFoundError(actionId);
  }
  const changes = await loadChanges(tx, actionId, limits);
  const rules = await listApprovedRules(tx);
  const tables = await loadTableFacts(tx, [
    ...new Set([
      ...changes.map(({ table }) => table),
      ...rules.flatMap(({ table, sourceTable }) => [table, sourceTable ?? table]),
    ]),
  ]);

  const rows = new RowStore(tx, tables);
  const folded = foldChanges(changes);
  const ownRows = folded.flatMap(({ table, pk, currentPk }) => [
    { table, pk },
    { table, pk: currentPk },
  ]);
  await rows.load(ownRows);
  const copies = await loadCopies(tx, actionId, changes, rules, rows, limits);

  const laterChanges = await loadLaterChanges(
    tx,
    actionId,
    changes[0]?.id ?? 0,
    [...ownRows, ...copies.map(({ source }) => source)],
    limits,
  );
  const involved = new Set([...changes, ...copies].map(({ table }) => table));
  const history: History = {
    action,
    changes,
    laterChanges,
    laterActions: await loadActions(tx, [
      ...new Set(laterChanges.map((change) => change.actionId)),
    ]),
    currentRows: rows.found,
    copies,
    tables,
    rules,
    events: await loadEvents(tx, actionId, [...involved]),
    erasures: await loadErasures(tx, actionId),
    refusals: await loadRefusals(tx, actionId, ownRows),
    refusalsMissing: await areRefusalsMissing(tx, actionId),
    undone: await loadUndoHistory(tx, actionId),
  };
  return { ...history, matches: await lookUp(tx, neededProbes(history), tables) };
}

/** Prints dates, intervals and numbers the way unwind.capture() does, so that they compare equal. */
async function matchCaptureFormats(tx: PoolClient): Promise<void> {
  await tx.query(
    `select set_config('timezone', 'UTC', true), set_config('datestyle', 'ISO, YMD', true),
            set_config('intervalstyle', 'postgres', true), set_config('extra_float_digits', '1', true),
            set_config('bytea_output', 'hex', true)`,
  );
}

async function loadActions(
  tx: PoolClient,
  ids: readonly number[],
): Promise<Record<number, ActionInfo>> {
  const { rows } = await tx.query<ActionInfo & { id: string }>(
    `select id, label, actor, source,
            to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at
     from unwind.action where id = any ($1::bigint[])`,
    [ids],
  );
  return Object.fromEntries(rows.map((row) => [Number(row.id), { ...row, id: Number(row.id) }]));
}

/** One more than allowed, to notice that there are too many. Null means all. */
function rowsToRead({ maxRows = Infinity }: ReadLimits): number | null {
  return maxRows === Infinity ? null : maxRows + 1;
}

function assertNotTooMany(
  rows: readonly unknown[],
  actionId: number,
  { maxRows = Infinity }: ReadLimits,
): void {
  if (rows.length > maxRows) {
    throw new TooManyRowsError(actionId, maxRows);
  }
}

export async function loadChanges(
  tx: PoolClient,
  actionId: number,
  limits: ReadLimits = {},
): Promise<LoggedChange[]> {
  const { rows } = await tx.query<LoggedChange & { id: string }>(
    `select id, table_name as "table", op, pk::text as pk, new_pk::text as "newPk",
            unwind.cells(old_row) as before, unwind.cells(new_row) as after,
            unwind_change.unrecorded, array(
              select col from unnest(changed_cols) col where col = any (unwind_change.unrecorded)
            ) as "unrecordedChanges",
            schema_version as "schemaVersion"
     from unwind.change unwind_change where action_id = $1
     order by unwind_change.id
     limit $2`,
    [actionId, rowsToRead(limits)],
  );
  assertNotTooMany(rows, actionId, limits);
  return rows.map((row) => ({ ...row, id: Number(row.id) }));
}

export interface RowRef {
  table: string;
  pk: JsonText;
}

async function loadLaterChanges(
  tx: PoolClient,
  actionId: number,
  afterId: number,
  refs: readonly RowRef[],
  limits: ReadLimits,
): Promise<LaterChange[]> {
  const unique = uniqueRefs(refs);
  const { rows } = await tx.query<LaterChange & { id: string; actionId: string }>(
    `with wanted as (
       select table_name, pk::jsonb as pk from unnest($1::text[], $2::text[]) w (table_name, pk)
     ),
     found as (
       select c.id from wanted w join unwind.change c on c.table_name = w.table_name and c.pk = w.pk
       where c.id > $4 and c.action_id <> $3
       union
       select c.id from wanted w
       join unwind.change c on c.table_name = w.table_name and c.new_pk = w.pk
       where c.new_pk is not null and c.id > $4 and c.action_id <> $3
     )
     select c.id, c.action_id as "actionId", c.table_name as "table", c.op,
            c.pk::text as pk, c.new_pk::text as "newPk",
            case when c.op = 'U' then array(
              select unnest(c.changed_cols)
              union
              select t.column_name from unwind.targeted_column t
              where t.action_id = c.action_id and t.table_name = c.table_name
              order by 1
            ) else '{}' end as touched
     from found join unwind.change c using (id)
     order by c.id
     limit $5`,
    [
      unique.map(({ table }) => table),
      unique.map(({ pk }) => pk),
      actionId,
      afterId,
      rowsToRead(limits),
    ],
  );
  assertNotTooMany(rows, actionId, limits);
  return rows.map((row) => ({ ...row, id: Number(row.id), actionId: Number(row.actionId) }));
}

async function loadEvents(
  tx: PoolClient,
  actionId: number,
  tables: readonly string[],
): Promise<UncoveredEvent[]> {
  const { rows } = await tx.query<UncoveredEvent>(
    `select e.kind, e.table_name as "table", coalesce(e.detail, '') as detail
     from unwind.uncovered_event e
     join unwind.action a on a.id = $1 and e.created_at >= a.xact_start
     where e.table_name = any ($2::text[])
     order by e.id`,
    [actionId, tables],
  );
  return rows;
}

export async function loadErasures(tx: PoolClient, actionId: number): Promise<Erasure[]> {
  const { rows } = await tx.query<Erasure>(
    `select table_name as "table", sum(changes)::int as changes, action_id = $1 as own
     from unwind.erasure where action_id >= $1
     group by 1, 3 order by 3 desc, 1`,
    [actionId],
  );
  return rows;
}

/** Reads what was refused because of these rows after the action, and before `until` if given. */
export async function loadRefusals(
  tx: PoolClient,
  actionId: number,
  refs: readonly RowRef[],
  until?: number,
): Promise<Refusal[]> {
  const unique = uniqueRefs(refs);
  const { rows } = await tx.query<Refusal>(
    `with recent as materialized (
       select * from unwind.refused_attempt
       where created_at >= (select created_at from unwind.action where id = $1)
         and ($4::bigint is null
           or created_at < (select created_at from unwind.action where id = $4))
     ),
     touched as (
       select w.table_name, (
         select jsonb_object_agg(key, value) from jsonb_each_text(w.pk::jsonb)
       ) as pk
       from unnest($2::text[], $3::text[]) w (table_name, pk)
     )
     select label, reason, actor,
            to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at
     from recent r
     where exists (
       select from touched t where t.table_name = r.refs ->> 'table' and t.pk = r.refs -> 'pk')
     order by r.id`,
    [actionId, unique.map(({ table }) => table), unique.map(({ pk }) => pk), until ?? null],
  );
  return rows;
}

/** Whether so many refusals were reported in that time that some weren't kept. */
export async function areRefusalsMissing(
  tx: PoolClient,
  actionId: number,
  until?: number,
): Promise<boolean> {
  const { rows } = await tx.query<{ missing: boolean }>(
    `select exists (
       select from unwind.refusal_gap
       where hour > (select created_at from unwind.action where id = $1) - interval '1 hour'
         and ($2::bigint is null
           or hour < (select created_at from unwind.action where id = $2))
     ) as missing`,
    [actionId, until ?? null],
  );
  return rows[0]?.missing ?? false;
}

async function loadUndoHistory(tx: PoolClient, actionId: number): Promise<UndoHistory> {
  const { rows } = await tx.query<{ chain: number[]; items: string[] }>(
    `with recursive chain (id, n) as (
       select undo_action_id, 1 from unwind.undo_run
       where target_action_id = $1 and status = 'applied'
       union all
       select r.undo_action_id, c.n + 1 from chain c
       join unwind.undo_run r on r.target_action_id = c.id and r.status = 'applied'
     )
     select (select coalesce(jsonb_agg(id order by n), '[]') from chain) as chain,
            (select coalesce(jsonb_agg(item -> 'id'), '[]')
             from unwind.undo_run r cross join jsonb_array_elements(r.plan -> 'items') item
             where r.target_action_id = $1 and r.status = 'applied') as items`,
    [actionId],
  );
  return { chain: rows[0]?.chain ?? [], plannedItems: rows[0]?.items ?? [] };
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
async function lookUp(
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
async function loadCopies(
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
         and c.id > (select min(since) from unnest($2::bigint[]) since)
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

function uniqueRefs(refs: readonly RowRef[]): RowRef[] {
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
