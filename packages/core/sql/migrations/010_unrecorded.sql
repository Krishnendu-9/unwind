-- Values that aren't in the log: those that a redact rule keeps out, and those that jsonb can't
-- hold. The log always names them, so that an undo can say what it doesn't know.

alter table unwind.change add column unrecorded text[] not null default '{}';

-- Who was connected to the database. The app chooses the label and the actor, but not this.
alter table unwind.action add column db_user text;

-- Numbers of the columns that are kept out. Numbers stay the same when a column is renamed, so a
-- secret stays hidden even on servers where Unwind doesn't notice the renaming.
alter table unwind.tracked_table add column redacted int2[] not null default '{}';

alter table unwind.rule drop constraint rule_kind_check;
alter table unwind.rule add constraint rule_kind_check
  check (kind in ('counter', 'copy', 'ignore', 'external', 'redact'));

create or replace function unwind.ensure_action() returns bigint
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
  insert into unwind.action (txid, label, actor, source, db_user)
  values (
    pg_current_xact_id(),
    nullif(current_setting('unwind.label', true), ''),
    nullif(current_setting('unwind.actor', true), ''),
    case when v_source in ('app', 'unwind') then v_source else 'unknown' end,
    session_user
  )
  returning id into v_id;
  return v_id;
end $$;

-- Turns a row into jsonb column by column, for rows that to_jsonb refuses. A json column can hold
-- "\u0000", and jsonb can't. Such a value is replaced by a text that only says whether it is the
-- same as another one, and its column is named in left_out.
create function unwind.recordable(p_row anyelement, out cells jsonb, out left_out text[])
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare
  v_name name;
  v_text text;
begin
  cells := '{}';
  left_out := '{}';
  for v_name in
    select a.attname from pg_type t join pg_attribute a on a.attrelid = t.typrelid
    where t.oid = pg_typeof(p_row) and a.attnum > 0 and not a.attisdropped
    order by a.attnum
  loop
    execute format('select to_json(($1).%I)::text', v_name) into v_text using p_row;
    if v_text is null or pg_input_is_valid(v_text, 'jsonb') then
      cells := cells || jsonb_build_object(v_name, v_text::jsonb);
    else
      cells := cells || jsonb_build_object(v_name, format('(can''t be recorded, %s)',
        left(encode(sha256(convert_to(v_text, 'UTF8')), 'hex'), 12)));
      left_out := left_out || v_name::text;
    end if;
  end loop;
end $$;

-- A current row as column name -> JSON text, in the same form as the log.
create function unwind.current_cells(p_row anyelement) returns jsonb
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
begin
  return unwind.cells(to_jsonb(p_row));
exception when data_exception or program_limit_exceeded then
  return unwind.cells((unwind.recordable(p_row)).cells);
end $$;

create or replace function unwind.capture() returns trigger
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
  v_left_out text[] := '{}';
  v_more text[];
begin
  select * into v_table from unwind.tracked_table where table_oid = tg_relid;
  if not found then
    raise exception 'Unwind cannot record this change to %.%', tg_table_schema, tg_table_name
      using hint = 'The table has Unwind triggers but is not registered. Run unwind.track again.';
  end if;

  -- What the app may save must never fail because of the log.
  begin
    if tg_op <> 'INSERT' then
      v_old := to_jsonb(old);
    end if;
    if tg_op <> 'DELETE' then
      v_new := to_jsonb(new);
    end if;
  exception when data_exception or program_limit_exceeded then
    if tg_op <> 'INSERT' then
      select r.cells, r.left_out into v_old, v_left_out from unwind.recordable(old) r;
    end if;
    if tg_op <> 'DELETE' then
      select r.cells, r.left_out into v_new, v_more from unwind.recordable(new) r;
      v_left_out := v_left_out || v_more;
    end if;
  end;

  if tg_op <> 'INSERT' then
    select jsonb_object_agg(col, v_old -> col) into v_pk from unnest(v_table.pk_cols) col;
  end if;
  if tg_op <> 'DELETE' then
    select jsonb_object_agg(col, v_new -> col) into v_new_pk from unnest(v_table.pk_cols) col;
  end if;
  if tg_op = 'UPDATE' then
    select coalesce(array_agg(n.key order by n.key), '{}') into v_changed
    from jsonb_each(v_new) n
    where n.value is distinct from v_old -> n.key;
  end if;

  if v_table.redacted <> '{}' or v_left_out <> '{}' then
    -- Without its key, a logged row could not be found again, so that always stays.
    select coalesce(array_agg(a.attname::text order by a.attname::text collate "C"), '{}')
    into v_left_out
    from pg_attribute a
    where a.attrelid = tg_relid and a.attnum > 0 and not a.attisdropped
      and (a.attnum = any (v_table.redacted) or a.attname::text = any (v_left_out))
      and a.attname::text <> all (v_table.pk_cols);
    v_old := v_old - v_left_out;
    v_new := v_new - v_left_out;
  end if;

  insert into unwind.change
    (action_id, table_name, op, pk, new_pk, old_row, new_row, changed_cols, schema_version, unrecorded)
  values (
    unwind.ensure_action(),
    v_table.table_name,
    left(tg_op, 1),
    coalesce(v_pk, v_new_pk),
    case when v_pk <> v_new_pk then v_new_pk end,
    v_old,
    v_new,
    v_changed,
    v_table.schema_version,
    v_left_out
  );
  return null;
end $$;

-- Whether the current user can see and lock every row of a table. If not, a hidden row can't be
-- told from a deleted one. Only a policy that is plainly "true" counts, because nobody can work out
-- in advance what another one lets through.
create function unwind.sees_all_rows(p_oid oid) returns boolean
language sql stable set search_path = pg_catalog, pg_temp as $$
  with mine as (
    select p.polcmd, p.polpermissive, pg_get_expr(p.polqual, p.polrelid) = 'true' as passes
    from pg_policy p
    where p.polrelid = p_oid and exists (
      select from unnest(p.polroles) role
      where role = 0 or (role <> 0 and pg_has_role(role, 'usage')))
  )
  -- r is for reading and w for updating, which also covers locking.
  select not row_security_active(p_oid) or (
    select bool_and(
      exists (select from mine m where m.polcmd in ('*', c.cmd) and m.polpermissive and m.passes)
      and not exists (
        select from mine m
        where m.polcmd in ('*', c.cmd) and not m.polpermissive and m.passes is not true))
    from (values ('r'::"char"), ('w'::"char")) c (cmd))
$$;

-- Tells the capture trigger which columns the approved redact rules name.
create function unwind.refresh_redacted(p_table text) returns void
language sql security definer set search_path = pg_catalog, pg_temp as $$
  update unwind.tracked_table t
  set redacted = wanted.columns
  from (
    select array(
      select a.attnum from unwind.tracked_table k
      join pg_attribute a on a.attrelid = k.table_oid and a.attnum > 0 and not a.attisdropped
      where k.table_name = p_table and exists (
        select from unwind.rule r
        where r.kind = 'redact' and r.status = 'approved'
          and r.table_name = k.table_name and r.column_name = a.attname)
      order by a.attnum) as columns
  ) wanted
  where t.table_name = p_table and t.redacted <> wanted.columns
$$;

create function unwind.on_rule_change() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op <> 'INSERT' and old.kind = 'redact' then
    perform unwind.refresh_redacted(old.table_name);
  end if;
  if tg_op <> 'DELETE' and new.kind = 'redact' then
    perform unwind.refresh_redacted(new.table_name);
  end if;
  return null;
end $$;
create trigger refresh_redacted after insert or update or delete on unwind.rule
  for each row execute function unwind.on_rule_change();

-- A table that is tracked again gets back what its rules say.
create function unwind.on_table_tracked() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform unwind.refresh_redacted(new.table_name);
  return null;
end $$;
create trigger refresh_redacted after insert on unwind.tracked_table
  for each row execute function unwind.on_table_tracked();

-- The operator manages the other rules. This kind decides what is recorded, like unwind.track. It
-- runs as the caller, or else it couldn't tell who that is.
create function unwind.guard_redact_rule() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if ((tg_op <> 'DELETE' and new.kind = 'redact') or (tg_op <> 'INSERT' and old.kind = 'redact'))
    and not pg_has_role(current_user, 'unwind_owner', 'member')
  then
    raise exception 'Only a member of unwind_owner can decide what is kept out of the log';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
create trigger guard_redact_rule before insert or update or delete on unwind.rule
  for each row execute function unwind.guard_redact_rule();

create or replace function unwind.record_schema_change(p_oid oid, p_detail text) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_name text := unwind.qualified_name(p_oid);
  v_layout jsonb := unwind.table_layout(p_oid);
  v_known unwind.tracked_table;
begin
  select * into v_known from unwind.tracked_table where table_oid = p_oid;
  -- A leftover entry from a table that used to have this name.
  delete from unwind.tracked_table where table_name = v_name and table_oid <> p_oid;
  update unwind.tracked_table
  set table_name = v_name,
    pk_cols = coalesce(unwind.primary_key(p_oid), pk_cols),
    layout = v_layout,
    schema_version = nextval('unwind.schema_version_seq')
  where table_oid = p_oid;

  -- A redact rule follows its column. In two steps, because columns can take over each other's
  -- names, and two rules can't have the same name even for a moment.
  update unwind.rule r
  set table_name = v_name, column_name = chr(1) || (n ->> 'name')
  from jsonb_array_elements(v_known.layout) o
  join jsonb_array_elements(v_layout) n on n -> 'attnum' = o -> 'attnum'
  where r.kind = 'redact' and r.table_name = v_known.table_name and r.column_name = o ->> 'name'
    and (r.table_name <> v_name or r.column_name <> n ->> 'name');
  if found then
    -- A rule that was left over from an earlier column of that name.
    delete from unwind.rule r using unwind.rule m
    where r.kind = 'redact' and m.kind = 'redact' and r.table_name = v_name and m.table_name = v_name
      and m.column_name = chr(1) || r.column_name
      and r.status <> 'rejected' and m.status <> 'rejected';
    update unwind.rule r set column_name = substr(r.column_name, 2)
    where r.kind = 'redact' and r.table_name = v_name and starts_with(r.column_name, chr(1));
  end if;
  perform unwind.refresh_redacted(v_name);

  insert into unwind.uncovered_event (kind, table_name, detail, txid)
  values ('ddl', v_name, p_detail, pg_current_xact_id());
end $$;

create or replace function unwind.check_rule(
  p_kind text,
  p_table regclass,
  p_column text,
  p_source_table regclass,
  p_source_column text,
  p_join jsonb,
  p_min_value numeric
) returns jsonb
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare
  v_type oid := unwind.require_column(p_table, p_column);
  v_join jsonb := p_join;
  v_keys bigint;
  v_pair record;
  v_why text;
  v_used record;
begin
  if p_kind = 'counter' and v_type not in ('int2'::regtype, 'int4'::regtype, 'int8'::regtype, 'numeric'::regtype) then
    raise exception 'A counter must be a whole number or numeric, but %.% is %',
      unwind.qualified_name(p_table), quote_ident(p_column), format_type(v_type, null);
  end if;
  if p_kind <> 'counter' and p_min_value is not null then
    raise exception 'Only a counter rule can have a minimum value';
  end if;
  if (p_kind = 'copy') <> (p_source_table is not null and p_source_column is not null) then
    raise exception 'A copy rule needs a source table and column, and other rules must not have one';
  end if;
  if p_kind = 'redact' then
    select case
      when p_column = any (unwind.primary_key(p_table)) then 'it is part of the primary key'
      when exists (
        select from pg_constraint c
        join pg_attribute a on a.attrelid = p_table and a.attname = p_column
        where c.contype = 'f' and (
          (c.conrelid = p_table and a.attnum = any (c.conkey))
          or (c.confrelid = p_table and a.attnum = any (c.confkey)))
      ) then 'it links two tables'
      else (
        select format('rule %s (%s) uses it', r.id, r.kind) from unwind.rule r
        where r.status = 'approved' and r.kind in ('counter', 'copy') and (
          (r.table_name = unwind.qualified_name(p_table)
            and (r.column_name = p_column or coalesce(r.join_map ? p_column, false)))
          or (r.source_table = unwind.qualified_name(p_table) and (r.source_column = p_column
            or exists (select from jsonb_each_text(r.join_map) j where j.value = p_column))))
        order by r.id limit 1)
    end into v_why;
    if v_why is not null then
      raise exception '%.% has to be in the log, because an undo needs it: %',
        unwind.qualified_name(p_table), quote_ident(p_column), v_why;
    end if;
  end if;

  if p_kind = 'copy' then
    perform unwind.require_column(p_source_table, p_source_column);
    if v_join is null then
      select count(*), min(joined::text)::jsonb into v_keys, v_join
      from (
        select jsonb_object_agg(child.attname, parent.attname) as joined
        from pg_constraint c
        cross join unnest(c.conkey, c.confkey) k (child_attnum, parent_attnum)
        join pg_attribute child on child.attrelid = c.conrelid and child.attnum = k.child_attnum
        join pg_attribute parent on parent.attrelid = c.confrelid and parent.attnum = k.parent_attnum
        where c.contype = 'f' and c.conrelid = p_table and c.confrelid = p_source_table
        group by c.oid
      ) keys;
      if v_keys <> 1 then
        raise exception 'Say which columns join % to %, because there are % foreign keys between them',
          unwind.qualified_name(p_table), unwind.qualified_name(p_source_table), v_keys;
      end if;
    end if;
    if v_join = '{}' then
      raise exception 'A copy rule needs at least one joined column';
    end if;
    for v_pair in select key, value from jsonb_each_text(v_join) loop
      perform unwind.require_column(p_table, v_pair.key);
      perform unwind.require_column(p_source_table, v_pair.value);
    end loop;
  else
    v_join := null;
  end if;

  if p_kind in ('counter', 'copy') then
    for v_used in
      select unwind.qualified_name(u.oid) as table_name, u.name
      from (
        select p_table::oid, p_column
        union all select p_source_table::oid, p_source_column
        union all select p_table::oid, key from jsonb_each_text(v_join)
        union all select p_source_table::oid, value from jsonb_each_text(v_join)
      ) u (oid, name)
      where exists (
        select from unwind.rule r
        where r.kind = 'redact' and r.status = 'approved'
          and r.table_name = unwind.qualified_name(u.oid) and r.column_name = u.name)
      limit 1
    loop
      raise exception '%.% is kept out of the log by a redact rule, and this rule needs it',
        v_used.table_name, quote_ident(v_used.name);
    end loop;
  end if;
  return v_join;
end $$;

-- Takes a column's values out of what was logged before its redact rule, and out of stored undo
-- plans. Runs as the caller, who must be a member of unwind_owner. The table needs its full name.
create function unwind.scrub(p_table text, p_column text)
returns table (changes bigint, undo_plans bigint)
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_oid oid := to_regclass(p_table);
  v_table text := coalesce(unwind.qualified_name(to_regclass(p_table)), p_table);
  v_values text[] := array['from', 'to', 'delta', 'expectedAfter'];
begin
  if exists (
    select from unwind.tracked_table t
    join pg_attribute a on a.attrelid = t.table_oid
    where t.table_oid = v_oid and a.attname = p_column and a.attnum > 0 and not a.attisdropped
      and a.attnum <> all (t.redacted)
  ) then
    raise exception '%.% is still being recorded. It needs a redact rule first',
      v_table, quote_ident(p_column)
      using hint = format('Run: unwind rules add redact %s.%s', v_table, quote_ident(p_column));
  end if;
  if exists (select from unwind.change c where c.table_name = v_table and c.pk ? p_column) then
    raise exception '%.% is part of the key of logged rows, so it can''t be taken out alone',
      v_table, quote_ident(p_column) using hint = 'unwind forget erases whole rows.';
  end if;
  if not exists (
    select from unwind.change c where c.table_name = v_table
      and (c.old_row ? p_column or c.new_row ? p_column or p_column = any (c.unrecorded))
  ) and not exists (
    select from pg_attribute a
    where a.attrelid = v_oid and a.attname = p_column and a.attnum > 0 and not a.attisdropped
  ) then
    raise exception 'There is no column %.%, and the log has none by that name',
      v_table, quote_ident(p_column);
  end if;

  update unwind.change c
  set old_row = c.old_row - p_column,
    new_row = c.new_row - p_column,
    unrecorded = array(select distinct col from unnest(c.unrecorded || p_column) col order by 1)
  where c.table_name = v_table and (c.old_row ? p_column or c.new_row ? p_column);
  get diagnostics changes = row_count;

  -- An item describes a write, and a question has its write inside it.
  update unwind.undo_run u
  set plan = u.plan || jsonb_build_object('items', cleaned.items)
  from (
    select r.id, jsonb_agg(case
      when i ->> 'table' <> v_table then i
      when jsonb_typeof(i -> 'write') = 'object' then i || jsonb_build_object('write',
        (case when i -> 'write' ->> 'column' = p_column then (i -> 'write') - v_values
          else i -> 'write' end) #- array['row', p_column])
      else (case when i ->> 'column' = p_column then i - v_values else i end) #- array['row', p_column]
    end order by n) as items
    from unwind.undo_run r
    cross join jsonb_array_elements(r.plan -> 'items') with ordinality e (i, n)
    group by r.id
  ) cleaned
  where cleaned.id = u.id and u.plan -> 'items' <> cleaned.items;
  get diagnostics undo_plans = row_count;
  return next;
end $$;

revoke all on function
  unwind.recordable(anyelement), unwind.current_cells(anyelement), unwind.sees_all_rows(oid),
  unwind.refresh_redacted(text), unwind.on_rule_change(), unwind.on_table_tracked(),
  unwind.guard_redact_rule(), unwind.scrub(text, text)
  from public;
grant execute on function
  unwind.recordable(anyelement), unwind.current_cells(anyelement), unwind.sees_all_rows(oid)
  to unwind_operator;
