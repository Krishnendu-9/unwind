-- Run by every install, as the installing user. Creating an event trigger needs a superuser, so
-- where that isn't allowed, install skips this file and unwind.schema_drift() is used instead.

create or replace function unwind.on_alter() returns event_trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  t record;
begin
  for t in
    select distinct k.table_oid, k.migration_started_at
    from pg_event_trigger_ddl_commands() d
    join unwind.tracked_table k on true
    join pg_class c on c.oid = k.table_oid
    where (d.classid = 'pg_class'::regclass and d.objid = k.table_oid)
      or (d.classid = 'pg_namespace'::regclass and d.objid = c.relnamespace)
  loop
    perform unwind.record_schema_change(t.table_oid, tg_tag);
    if t.migration_started_at is null then
      perform unwind.install_triggers(t.table_oid);
    end if;
  end loop;
end $$;

create or replace function unwind.on_drop() returns event_trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  with dropped as (
    delete from unwind.tracked_table
    where table_oid in (
      select objid from pg_event_trigger_dropped_objects()
      where classid = 'pg_class'::regclass and objsubid = 0)
    returning table_name
  )
  insert into unwind.uncovered_event (kind, table_name, detail, txid)
  select 'ddl', table_name, tg_tag, pg_current_xact_id() from dropped;
end $$;

revoke all on function unwind.on_alter(), unwind.on_drop() from public;

drop event trigger if exists unwind_on_alter;
create event trigger unwind_on_alter on ddl_command_end
  when tag in ('ALTER TABLE', 'ALTER SCHEMA') execute function unwind.on_alter();

drop event trigger if exists unwind_on_drop;
create event trigger unwind_on_drop on sql_drop
  when tag in ('DROP TABLE', 'DROP SCHEMA', 'DROP OWNED') execute function unwind.on_drop();
