-- The trigger functions. They run as unwind_owner, so an app role can write to the log only by
-- changing a tracked table.

create function unwind.current_action() returns bigint
language sql stable as $$
  select id from unwind.action where txid = pg_current_xact_id() and xact_start = now()
$$;

-- Finds this transaction's action, or creates it. The id is looked up every time instead of being
-- remembered in a session setting, because an app could change such a setting.
create function unwind.ensure_action() returns bigint
language plpgsql as $$
declare
  v_id bigint := unwind.current_action();
  v_source text := current_setting('unwind.source', true);
begin
  if v_id is not null then
    return v_id;
  end if;

  if v_source = 'unwind' and not pg_has_role(session_user, 'unwind_operator', 'member') then
    v_source := 'unknown';
  end if;

  -- After a transaction that used these settings, they read as '' and not as null.
  insert into unwind.action (txid, label, actor, source)
  values (
    pg_current_xact_id(),
    nullif(current_setting('unwind.label', true), ''),
    nullif(current_setting('unwind.actor', true), ''),
    case when v_source in ('app', 'unwind') then v_source else 'unknown' end
  )
  returning id into v_id;
  return v_id;
end $$;

-- AFTER INSERT OR UPDATE OR DELETE, for each row. The settings below make the logged text the same
-- in every session: a timestamp must not look different because someone's time zone is.
create function unwind.capture() returns trigger
language plpgsql security definer
set search_path = pg_catalog, pg_temp
set timezone = 'UTC'
set datestyle = 'ISO, YMD'
set intervalstyle = 'postgres'
set extra_float_digits = 1
set bytea_output = 'hex'
as $$
declare
  v_table unwind.tracked_table;
  v_old jsonb;
  v_new jsonb;
  v_pk jsonb;
  v_new_pk jsonb;
  v_changed text[];
begin
  select * into v_table from unwind.tracked_table where table_oid = tg_relid;
  if not found then
    raise exception 'Unwind cannot record this change to %.%', tg_table_schema, tg_table_name
      using hint = 'The table has Unwind triggers but is not registered. Run unwind.track again.';
  end if;

  if tg_op <> 'INSERT' then
    v_old := to_jsonb(old);
    select jsonb_object_agg(col, v_old -> col) into v_pk from unnest(v_table.pk_cols) col;
  end if;
  if tg_op <> 'DELETE' then
    v_new := to_jsonb(new);
    select jsonb_object_agg(col, v_new -> col) into v_new_pk from unnest(v_table.pk_cols) col;
  end if;
  if tg_op = 'UPDATE' then
    select coalesce(array_agg(n.key order by n.key), '{}') into v_changed
    from jsonb_each(v_new) n
    where n.value is distinct from v_old -> n.key;
  end if;

  insert into unwind.change
    (action_id, table_name, op, pk, new_pk, old_row, new_row, changed_cols, schema_version)
  values (
    unwind.ensure_action(),
    v_table.table_name,
    left(tg_op, 1),
    coalesce(v_pk, v_new_pk),
    case when v_pk <> v_new_pk then v_new_pk end,
    v_old,
    v_new,
    v_changed,
    v_table.schema_version
  );
  return null;
end $$;

-- AFTER UPDATE OF <column>, for each statement. The argument is the column's number, which stays
-- the same when the column is renamed.
create function unwind.capture_target() returns trigger
language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_action bigint := unwind.current_action();
begin
  -- This also fires when no row matched. Row triggers run first, so if there is no action yet,
  -- nothing has been changed and there is nothing to record.
  if v_action is not null then
    insert into unwind.targeted_column (action_id, table_name, column_name)
    select v_action, t.table_name, a.attname
    from unwind.tracked_table t
    join pg_attribute a on a.attrelid = t.table_oid
    where t.table_oid = tg_relid and a.attnum = tg_argv[0]::int2
    on conflict do nothing;
  end if;
  return null;
end $$;

-- BEFORE TRUNCATE. Row triggers don't see a TRUNCATE.
create function unwind.guard_truncate() returns trigger
language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_table unwind.tracked_table;
begin
  select * into v_table from unwind.tracked_table where table_oid = tg_relid;
  if v_table.allow_truncate then
    insert into unwind.uncovered_event (kind, table_name, detail, txid)
    values ('truncate', v_table.table_name, 'TRUNCATE', pg_current_xact_id());
    return null;
  end if;
  raise exception 'TRUNCATE on %.% is blocked because Unwind tracks it',
    tg_table_schema, tg_table_name
    using errcode = 'feature_not_supported',
      hint = 'Use DELETE, which can be undone, or track the table with TRUNCATE allowed.';
end $$;
