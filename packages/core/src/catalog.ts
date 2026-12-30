import type { Pool, PoolClient } from 'pg';
import type { TableFacts } from './planner/snapshot.js';

/**
 * Reads what PostgreSQL itself knows about the named tables, and about every table joined to them by
 * a foreign key in either direction. Names of tables that no longer exist are skipped.
 */
export async function loadTableFacts(
  tx: Pool | PoolClient,
  names: readonly string[],
): Promise<Record<string, TableFacts>> {
  const { rows } = await tx.query<{ facts: TableFacts }>(
    `with named as (
       select to_regclass(name)::oid as oid from unnest($1::text[]) name
     ),
     wanted as (
       select oid from named where oid is not null
       union
       select confrelid from pg_constraint where contype = 'f' and conrelid in (select oid from named)
       union
       select conrelid from pg_constraint where contype = 'f' and confrelid in (select oid from named)
     ),
     -- Asked once for all tables. Most databases have no such code, and asking for each table takes
     -- longer than everything else here together.
     suspicious as materialized (
       select exists (
         select from unwind.foreign_code(array(select unwind.qualified_name(oid) from wanted)) f
         where not f.trusted
       ) as found
     )
     select jsonb_build_object(
       'name', unwind.qualified_name(w.oid),
       'schemaVersion', t.schema_version,
       'drift', d.problem,
       'hidesRows', not unwind.sees_all_rows(w.oid),
       'foreignCode', case when not (select found from suspicious) then '[]' else (
         select coalesce(jsonb_agg(jsonb_build_object(
           'name', f.name, 'owner', f.owner, 'onRead', f.on_read) order by f.name), '[]')
         from unwind.foreign_code(array[unwind.qualified_name(w.oid)]) f where not f.trusted
       ) end,
       'pk', coalesce(to_jsonb(unwind.primary_key(w.oid)), '[]'),
       'columns', (
         select coalesce(jsonb_agg(jsonb_build_object(
           'name', a.attname, 'generated', a.attgenerated <> '',
           'fixed', a.attidentity = 'a',
           'required', a.attnotnull and not a.atthasdef and a.attidentity = '',
           'redacted', a.attnum = any (coalesce(t.redacted, '{}'))) order by a.attnum), '[]')
         from pg_attribute a
         where a.attrelid = w.oid and a.attnum > 0 and not a.attisdropped
       ),
       'uniques', (
         select coalesce(jsonb_agg(jsonb_build_object(
           'nullsEqual', i.indnullsnotdistinct,
           'columns', (
             select jsonb_agg(a.attname order by n)
             from generate_series(0, i.indnkeyatts - 1) n
             join pg_attribute a on a.attrelid = w.oid and a.attnum = i.indkey[n]
           )) order by i.indexrelid), '[]')
         from pg_index i
         where i.indrelid = w.oid and i.indisunique and not i.indisprimary
           and i.indexprs is null and i.indpred is null
       ),
       'uncheckedIndexes', (
         select coalesce(jsonb_agg(c.relname order by c.relname), '[]')
         from pg_index i join pg_class c on c.oid = i.indexrelid
         where i.indrelid = w.oid
           and (i.indisexclusion or (i.indisunique and (i.indexprs is not null or i.indpred is not null)))
       ),
       'uncheckedKeys', (
         select coalesce(jsonb_agg(c.conname order by c.conname), '[]')
         from pg_constraint c
         where c.contype = 'f' and w.oid in (c.conrelid, c.confrelid)
           and (to_jsonb(c) ->> 'conperiod')::boolean
       ),
       'foreignKeys', (
         select coalesce(jsonb_agg(jsonb_build_object(
           'parent', unwind.qualified_name(c.confrelid),
           'columns', (
             select jsonb_agg(a.attname order by k.n)
             from unnest(c.conkey) with ordinality k (attnum, n)
             join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
           ),
           'parentColumns', (
             select jsonb_agg(a.attname order by k.n)
             from unnest(c.confkey) with ordinality k (attnum, n)
             join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.attnum
           ),
           'onDelete', case c.confdeltype
             when 'c' then 'delete' when 'n' then 'overwrite' when 'd' then 'overwrite'
             else 'nothing' end,
           -- Neither of these columns exists before PostgreSQL 18.
           'exact', coalesce((to_jsonb(c) ->> 'conenforced')::boolean, true)
             and not coalesce((to_jsonb(c) ->> 'conperiod')::boolean, false),
           'deferrable', c.condeferrable) order by c.oid), '[]')
         from pg_constraint c
         where c.conrelid = w.oid and c.contype = 'f'
       ),
       'triggers', (
         select coalesce(jsonb_agg(jsonb_build_object(
           'name', g.tgname,
           -- Bits of tgtype: 4 insert, 8 delete, 16 update.
           'events', to_jsonb(array_remove(array[
             case when g.tgtype & 4 <> 0 then 'I' end,
             case when g.tgtype & 16 <> 0 then 'U' end,
             case when g.tgtype & 8 <> 0 then 'D' end], null))) order by g.tgname), '[]')
         from pg_trigger g
         join pg_proc p on p.oid = g.tgfoid
         where g.tgrelid = w.oid and not g.tgisinternal and g.tgenabled in ('O', 'A')
           and p.pronamespace <> 'unwind'::regnamespace
       )
     ) as facts
     from wanted w
     left join unwind.tracked_table t on t.table_oid = w.oid
     left join unwind.schema_drift() d on d.table_name = t.table_name
     order by unwind.qualified_name(w.oid)`,
    [names],
  );
  return Object.fromEntries(rows.map(({ facts }) => [facts.name, facts]));
}
