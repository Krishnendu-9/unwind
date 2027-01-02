import type { PoolClient } from 'pg';
import type {
  ActionInfo,
  Erasure,
  LaterChange,
  LoggedChange,
  Refusal,
  UncoveredEvent,
  UndoHistory,
} from '../planner/snapshot.js';
import { isSeen, type Access } from './access.js';
import { assertNotTooMany, rowsToRead, type ReadLimits } from './limits.js';
import { uniqueRefs, type RowRef } from './rows.js';

/** Prints dates, intervals and numbers the way unwind.capture() does, so that they compare equal. */
export async function matchCaptureFormats(tx: PoolClient): Promise<void> {
  await tx.query(
    `select set_config('timezone', 'UTC', true), set_config('datestyle', 'ISO, YMD', true),
            set_config('intervalstyle', 'postgres', true), set_config('extra_float_digits', '1', true),
            set_config('bytea_output', 'hex', true)`,
  );
}

export async function loadActions(
  tx: PoolClient,
  ids: readonly number[],
  { tables }: Access = {},
): Promise<Record<number, ActionInfo>> {
  const { rows } = await tx.query<ActionInfo & { id: string }>(
    // The app's description is about the whole action, so it can name what somebody may not see.
    `select id, case when ${isSeen('action.id', '$2')} then label end as label, actor, source,
            to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at
     from unwind.action where id = any ($1::bigint[])`,
    [ids, tables ?? null],
  );
  return Object.fromEntries(rows.map((row) => [Number(row.id), { ...row, id: Number(row.id) }]));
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

export async function loadLaterChanges(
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

export async function loadEvents(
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

export async function loadUndoHistory(tx: PoolClient, actionId: number): Promise<UndoHistory> {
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
