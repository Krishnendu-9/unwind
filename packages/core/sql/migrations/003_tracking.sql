-- Functions for tracking tables. They run as the caller, who must own the table and be a member of
-- unwind_owner.

create function unwind.qualified_name(p_oid oid) returns text
language sql stable set search_path = pg_catalog, pg_temp as $$
  select format('%I.%I', n.nspname, c.relname)
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.oid = p_oid
$$;

create function unwind.primary_key(p_oid oid) returns text[]
language sql stable set search_path = pg_catalog, pg_temp as $$
  select array_agg(a.attname::text order by k.position)
  from pg_constraint c
  cross join unnest(c.conkey) with ordinality k (attnum, position)
  join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
  where c.conrelid = p_oid and c.contype = 'p'
$$;

create function unwind.table_layout(p_oid oid) returns jsonb
language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'attnum', attnum,
    'name', attname,
    'type', format_type(atttypid, atttypmod),
    'generated', attgenerated <> ''
  ) order by attnum), '[]')
  from pg_attribute
  where attrelid = p_oid and attnum > 0 and not attisdropped
$$;

-- Creates whichever triggers are missing or disabled. Returns true if there were any.
create function unwind.install_triggers(p_oid oid) returns boolean
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_table text := unwind.qualified_name(p_oid);
  v_changed boolean := false;
  v_enabled "char";
  t record;
begin
  -- Triggers fire in name order. "00_" puts capture ahead of the app's own triggers, so if one of
  -- those updates the same row again, both changes are logged in the order they happened.
  for t in
    select '00_unwind_capture' as name, 'after insert or update or delete' as event,
      'row' as level, 'unwind.capture()' as call
    union all
    select '00_unwind_truncate', 'before truncate', 'statement', 'unwind.guard_truncate()'
    union all
    select format('00_unwind_target_%s', attnum), format('after update of %I', attname),
      'statement', format('unwind.capture_target(%s)', attnum)
    from pg_attribute
    where attrelid = p_oid and attnum > 0 and not attisdropped and attgenerated = ''
  loop
    select tgenabled into v_enabled from pg_trigger where tgrelid = p_oid and tgname = t.name;
    if found then
      continue when v_enabled in ('O', 'A');
      execute format('drop trigger %I on %s', t.name, v_table);
    end if;
    execute format('create trigger %I %s on %s for each %s execute function %s',
      t.name, t.event, v_table, t.level, t.call);
    v_changed := true;
  end loop;
  return v_changed;
end $$;

create function unwind.drop_triggers(p_oid oid, p_functions regproc[]) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_name name;
begin
  for v_name in
    select tgname from pg_trigger where tgrelid = p_oid and tgfoid = any (p_functions::oid[])
  loop
    execute format('drop trigger %I on %s', v_name, unwind.qualified_name(p_oid));
  end loop;
end $$;

-- Stores the table's current name, key and columns under a new version, and records why.
create function unwind.record_schema_change(p_oid oid, p_detail text) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_name text := unwind.qualified_name(p_oid);
begin
  -- A leftover entry from a table that used to have this name.
  delete from unwind.tracked_table where table_name = v_name and table_oid <> p_oid;
  update unwind.tracked_table
  set table_name = v_name,
    pk_cols = coalesce(unwind.primary_key(p_oid), pk_cols),
    layout = unwind.table_layout(p_oid),
    schema_version = nextval('unwind.schema_version_seq')
  where table_oid = p_oid;
  insert into unwind.uncovered_event (kind, table_name, detail, txid)
  values ('ddl', v_name, p_detail, pg_current_xact_id());
end $$;

create function unwind.track(p_table regclass, p_allow_truncate boolean default null) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_name text := unwind.qualified_name(p_table);
  v_class pg_class;
  v_problem text;
  v_known unwind.tracked_table;
  v_repaired boolean;
begin
  select * into v_class from pg_class where oid = p_table;
  v_problem := case
    when v_class.relnamespace::regnamespace::text in ('unwind', 'pg_catalog', 'information_schema')
      then 'it is a system table'
    when v_class.relkind = 'p' or v_class.relispartition then 'partitioned tables are not supported yet'
    when v_class.relkind <> 'r' then 'it is not an ordinary table'
    when v_class.relpersistence = 't' then 'it is a temporary table'
    when exists (select from pg_inherits where p_table in (inhrelid, inhparent))
      then 'table inheritance is not supported'
  end;
  if v_problem is not null then
    raise exception '% cannot be tracked: %', v_name, v_problem;
  end if;
  if unwind.primary_key(p_table) is null then
    raise exception '% cannot be tracked: it has no primary key', v_name;
  end if;

  -- Nobody can write to the table between reading its layout and creating the triggers.
  execute format('lock table %s in share row exclusive mode', v_name);

  select * into v_known from unwind.tracked_table where table_oid = p_table;
  if v_known.migration_started_at is not null then
    raise exception '% has an unfinished migration', v_name
      using hint = 'Call unwind.end_migration for this table.';
  end if;

  v_repaired := unwind.install_triggers(p_table);
  if v_known.table_oid is null then
    delete from unwind.tracked_table where table_name = v_name;
    insert into unwind.tracked_table (table_name, table_oid, pk_cols, layout)
    values (v_name, p_table, unwind.primary_key(p_table), unwind.table_layout(p_table));
  elsif v_repaired
    or v_known.table_name <> v_name
    or v_known.pk_cols <> unwind.primary_key(p_table)
    or v_known.layout <> unwind.table_layout(p_table)
  then
    perform unwind.record_schema_change(p_table, 'the table or its triggers had changed');
  end if;

  if p_allow_truncate is not null then
    update unwind.tracked_table set allow_truncate = p_allow_truncate where table_oid = p_table;
  end if;
end $$;

create function unwind.untrack(p_table regclass) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  delete from unwind.tracked_table where table_oid = p_table;
  if not found then
    raise exception '% is not tracked', unwind.qualified_name(p_table);
  end if;
  perform unwind.drop_triggers(p_table,
    array['unwind.capture', 'unwind.capture_target', 'unwind.guard_truncate']::regproc[]);
end $$;

-- PostgreSQL won't drop a column, or change its type, while an UPDATE OF trigger names it. These
-- two functions go around a migration. Row changes are still captured in between.
create function unwind.begin_migration(p_table regclass) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  update unwind.tracked_table set migration_started_at = coalesce(migration_started_at, now())
  where table_oid = p_table;
  if not found then
    raise exception '% is not tracked', unwind.qualified_name(p_table);
  end if;
  perform unwind.drop_triggers(p_table, array['unwind.capture_target']::regproc[]);
end $$;

create function unwind.end_migration(p_table regclass) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  update unwind.tracked_table set migration_started_at = null
  where table_oid = p_table and migration_started_at is not null;
  if not found then
    raise exception '% has no unfinished migration', unwind.qualified_name(p_table);
  end if;
  perform unwind.install_triggers(p_table);
  perform unwind.record_schema_change(p_table, 'migration');
end $$;

-- Tracked tables whose real definition no longer matches what was stored. This is how schema
-- changes are noticed on servers that don't allow event triggers.
create function unwind.schema_drift() returns table (table_name text, problem text)
language sql stable set search_path = pg_catalog, pg_temp as $$
  select d.table_name, d.problem
  from (
    select t.table_name, case
      when c.oid is null then 'it was dropped'
      when t.migration_started_at is not null then 'a migration was started and not finished'
      when t.table_name <> unwind.qualified_name(c.oid)
        then 'it was renamed to ' || unwind.qualified_name(c.oid)
      when t.layout <> unwind.table_layout(c.oid) then 'its columns changed'
      when t.pk_cols is distinct from unwind.primary_key(c.oid) then 'its primary key changed'
    end as problem
    from unwind.tracked_table t
    left join pg_class c on c.oid = t.table_oid
  ) d
  where d.problem is not null
  order by d.table_name
$$;
