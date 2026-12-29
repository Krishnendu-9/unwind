-- PostgreSQL runs a table's triggers, constraints, defaults and so on with the rights of whoever
-- changes a row. So the owner of a table could wait for an undo and use the operator's rights. Such
-- code only runs if it belongs to someone who gains nothing by it, or if it was approved.

create table unwind.trusted_code (
  name text primary key,
  -- A hash of the code and its owner. If either changes, the approval no longer counts.
  definition text not null,
  trusted_by text not null default session_user,
  trusted_at timestamptz not null default now()
);
grant select on unwind.trusted_code to unwind_operator;

-- Whether a role gains nothing if its code runs with our rights: it can approve code anyway, or it
-- can already do whatever we can. Runs as the caller, or else it couldn't tell who that is.
create function unwind.gains_nothing(p_role oid) returns boolean
language sql stable set search_path = pg_catalog, pg_temp as $$
  select pg_has_role(p_role, 'unwind_owner'::name, 'member')
    or (pg_has_role(p_role, current_user, 'member') and pg_has_role(p_role, session_user, 'member'))
$$;

-- Whether a function can't do any harm inside an expression. Many of PostgreSQL's own functions can:
-- query_to_xml runs any SQL it is given, and needs no other code around it.
create function unwind.is_harmless(p_function oid) returns boolean
language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce((
    select p.provolatile = 'i'
      or (p.pronamespace = 'pg_catalog'::regnamespace and (
        p.proname in ('now', 'clock_timestamp', 'statement_timestamp', 'transaction_timestamp',
          'timezone', 'date_trunc', 'date_part', 'extract', 'to_char', 'concat', 'concat_ws', 'format',
          'random', 'gen_random_uuid', 'nextval')
        or (p.provolatile = 's' and not exists (
          select from unnest(p.proargtypes) a (type) join pg_type t on t.oid = a.type
          where t.typcategory not in ('D', 'T')))))
      -- Only a superuser can create a function in C.
      or (l.lanname = 'c' and p.proname ~ '^uuid_generate_v\d')
    from pg_proc p join pg_language l on l.oid = p.prolang where p.oid = p_function), false)
$$;

-- The code that can run when these tables are read or changed, and that belongs to someone who would
-- gain by it. Tables that no longer exist are skipped.
create function unwind.foreign_code(p_tables text[])
returns table (
  name text,
  owner text,
  source text,
  definition text,
  trusted boolean,
  -- Whether it already runs when a row is read.
  on_read boolean,
  -- Also changes if the code was replaced and then put back.
  version text
)
language sql stable set search_path = pg_catalog, pg_temp set jit = off as $$
  with recursive tables (oid) as (
    select to_regclass(t)::oid from unnest(p_tables) t where to_regclass(t) is not null
    union
    -- A changed key also changes the rows that point at it.
    select c.conrelid from tables t join pg_constraint c on c.confrelid = t.oid
    where c.contype = 'f' and c.confupdtype in ('c', 'n', 'd')
  ),
  -- Everything that belongs to the tables, and everything that uses in turn.
  used (class, id, on_read) as (
    select o.* from tables t cross join lateral (
      select 'pg_trigger'::regclass::oid, g.oid, false from pg_trigger g
      where g.tgrelid = t.oid and not g.tgisinternal and g.tgenabled in ('O', 'A')
      union all
      select 'pg_constraint'::regclass, c.oid, false from pg_constraint c where c.conrelid = t.oid
      union all
      select 'pg_attrdef'::regclass, d.oid, false from pg_attrdef d where d.adrelid = t.oid
      union all
      select 'pg_class'::regclass, i.indexrelid, false from pg_index i where i.indrelid = t.oid
      union all
      select 'pg_rewrite'::regclass, r.oid, false from pg_rewrite r
      where r.ev_class = t.oid and r.ev_enabled in ('O', 'A')
      union all
      select 'pg_policy'::regclass, p.oid, false from pg_policy p
      where p.polrelid = t.oid and row_security_active(t.oid)
      union all
      select 'pg_type'::regclass, a.atttypid, true from pg_attribute a
      where a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
    ) o
    union
    select n.class, n.id, u.on_read from used u cross join lateral (
      select d.refclassid, d.refobjid from pg_depend d
      where d.classid = u.class and d.objid = u.id and (
        d.refclassid in ('pg_proc'::regclass, 'pg_operator'::regclass, 'pg_type'::regclass)
        or (d.refclassid = 'pg_class'::regclass and u.class = 'pg_type'::regclass))
      union all
      select 'pg_constraint'::regclass, c.oid from pg_constraint c
      where u.class = 'pg_type'::regclass and c.contypid = u.id
      union all
      -- Turning a row into jsonb uses a type's own cast, if it has one.
      select 'pg_proc'::regclass, c.castfunc from pg_cast c
      where u.class = 'pg_type'::regclass and c.castsource = u.id and c.castfunc <> 0
        and c.casttarget in ('json'::regtype, 'jsonb'::regtype)
    ) n (class, id)
  ),
  functions as (
    select format('function %I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) as name,
      p.proowner as owner, u.on_read, p.xmin::text as version,
      case when p.prokind = 'a' then (to_jsonb(p) - array['oid', 'proacl'])::text
        else pg_get_functiondef(p.oid) end as source
    from used u
    join pg_proc p on u.class = 'pg_proc'::regclass and p.oid = u.id
    join pg_namespace n on n.oid = p.pronamespace
    join pg_language l on l.oid = p.prolang
    where l.lanname not in ('c', 'internal')
  ),
  -- Code without a function of its own. PostgreSQL stores it as a tree that names functions by oid.
  expressions as (
    select format('constraint %I on %s', c.conname, unwind.qualified_name(c.conrelid)) as name,
      r.relowner as owner, u.on_read, c.xmin::text as version, c.conbin::text as tree,
      pg_get_constraintdef(c.oid) as source
    from used u join pg_constraint c on u.class = 'pg_constraint'::regclass and c.oid = u.id
    join pg_class r on r.oid = c.conrelid
    where c.contype = 'c'
    union all
    select format('constraint %I of type %s', c.conname, format_type(t.oid, null)), t.typowner, u.on_read,
      c.xmin::text, c.conbin::text, pg_get_constraintdef(c.oid)
    from used u join pg_constraint c on u.class = 'pg_constraint'::regclass and c.oid = u.id
    join pg_type t on t.oid = c.contypid
    union all
    select format('default of type %s', format_type(t.oid, null)), t.typowner, false,
      t.xmin::text, t.typdefaultbin::text, t.typdefault
    from used u join pg_type t on u.class = 'pg_type'::regclass and t.oid = u.id
    where t.typdefaultbin is not null
    union all
    select format('default of %s.%I', unwind.qualified_name(d.adrelid), a.attname), r.relowner, u.on_read,
      d.xmin::text, d.adbin::text, pg_get_expr(d.adbin, d.adrelid)
    from used u join pg_attrdef d on u.class = 'pg_attrdef'::regclass and d.oid = u.id
    join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
    join pg_class r on r.oid = d.adrelid
    union all
    -- PostgreSQL doesn't store who created a trigger, and it needn't be the table's owner.
    select format('trigger %I on %s', g.tgname, unwind.qualified_name(g.tgrelid)), null, u.on_read,
      g.xmin::text, g.tgqual::text, pg_get_triggerdef(g.oid)
    from used u join pg_trigger g on u.class = 'pg_trigger'::regclass and g.oid = u.id
    where g.tgqual is not null
    union all
    select format('policy %I on %s', p.polname, unwind.qualified_name(p.polrelid)), r.relowner, u.on_read,
      p.xmin::text, concat(p.polqual::text, p.polwithcheck::text),
      concat_ws(' ', 'using', pg_get_expr(p.polqual, p.polrelid),
        'with check', pg_get_expr(p.polwithcheck, p.polrelid))
    from used u join pg_policy p on u.class = 'pg_policy'::regclass and p.oid = u.id
    join pg_class r on r.oid = p.polrelid
    union all
    -- A rule can hold whole statements, so its tree isn't looked at.
    select format('rule %I on %s', w.rulename, unwind.qualified_name(w.ev_class)), r.relowner, u.on_read,
      w.xmin::text, null, pg_get_ruledef(w.oid)
    from used u join pg_rewrite w on u.class = 'pg_rewrite'::regclass and w.oid = u.id
    join pg_class r on r.oid = w.ev_class
  ),
  found as (
    select f.name, f.owner, f.on_read, f.version, f.source from functions f
    union all
    select e.name, e.owner, e.on_read, e.version, e.source from expressions e
    where e.tree is null or exists (
      select from regexp_matches(e.tree, ':(?:funcid|opfuncid|aggfnoid|winfnoid) (\d+)', 'g') m
      where not unwind.is_harmless(m[1]::oid))
  ),
  hashed as (
    select f.name, coalesce(pg_get_userbyid(f.owner)::text, 'someone') as owner, f.source, f.version,
      encode(sha256(convert_to(concat_ws(chr(1), pg_get_userbyid(f.owner), f.source), 'UTF8')), 'hex')
        as definition,
      bool_or(f.on_read) as on_read
    from found f
    where f.owner is null or not unwind.gains_nothing(f.owner)
    group by f.name, f.owner, f.source, f.version
  )
  select h.name, h.owner, h.source, h.definition,
    exists (select from unwind.trusted_code t where t.name = h.name and t.definition = h.definition),
    h.on_read, h.version
  from hashed h
  order by h.name
$$;

-- The same for the tables that the current transaction has changed as well. An app trigger can
-- change a table that the plan doesn't mention.
create function unwind.foreign_code_now(p_tables text[])
returns table (name text, owner text, trusted boolean, version text)
language sql stable set search_path = pg_catalog, pg_temp as $$
  select f.name, f.owner, f.trusted, f.version
  from unwind.foreign_code(p_tables || array(
    select distinct c.table_name from unwind.change c where c.action_id = unwind.current_action())) f
$$;

-- Approves one piece of code, exactly as it was shown. Runs as the caller, who must be a member of
-- unwind_owner.
create function unwind.trust_code(p_name text, p_definition text, p_by text default null) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if not pg_has_role(current_user, 'unwind_owner', 'member') then
    raise exception 'Only a member of unwind_owner can approve code';
  end if;
  if not exists (
    select from unwind.foreign_code(array(select t.table_name from unwind.tracked_table t)) f
    where f.name = p_name and f.definition = p_definition
  ) then
    raise exception 'There is no such code any more, or it was changed a moment ago: %', p_name;
  end if;
  insert into unwind.trusted_code (name, definition, trusted_by)
  values (p_name, p_definition, coalesce(p_by, session_user))
  on conflict (name) do update
  set definition = excluded.definition, trusted_by = excluded.trusted_by, trusted_at = now();
end $$;

create function unwind.distrust_code(p_name text) returns boolean
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  delete from unwind.trusted_code t where t.name = p_name;
  return found;
end $$;

-- Columns whose values unwind.capture must not turn into json, because a cast of the app's would run
-- with the rights of unwind_owner. PostgreSQL's own types are out of the question, and those of an
-- extension are written in C.
create function unwind.untouchable_columns(p_table oid) returns text[]
language sql stable set search_path = pg_catalog, pg_temp as $$
  with recursive types (attname, oid) as (
    select a.attname::text, a.atttypid from pg_attribute a
    where a.attrelid = p_table and a.attnum > 0 and not a.attisdropped and a.atttypid >= 16384
    union
    select t.attname, d.oid from types t
    join pg_type y on y.oid = t.oid
    cross join lateral (
      select y.typelem union all select y.typbasetype
      union all select r.rngsubtype from pg_range r where y.oid in (r.rngtypid, r.rngmultitypid)
      union all select a.atttypid from pg_attribute a
      where a.attrelid = y.typrelid and a.attnum > 0 and not a.attisdropped
    ) d (oid)
    where d.oid >= 16384
  )
  select coalesce(array_agg(distinct t.attname), '{}')
  from types t
  join pg_cast c on c.castsource = t.oid and c.casttarget in ('json'::regtype, 'jsonb'::regtype)
  join pg_proc p on p.oid = c.castfunc
  join pg_language l on l.oid = p.prolang
  where l.lanname not in ('c', 'internal') and not pg_has_role(p.proowner, 'unwind_owner'::name, 'member')
$$;

-- As before, but values of untouchable columns are left out.
drop function unwind.recordable(anyelement);
create function unwind.recordable(
  p_row anyelement, p_untouchable text[] default '{}', out cells jsonb, out left_out text[]
)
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
    if v_name::text = any (p_untouchable) then
      -- format doesn't use casts. The text is only there in case the column is part of the key.
      execute format('select format(''%%s'', ($1).%I)', v_name) into v_text using p_row;
      cells := cells || jsonb_build_object(v_name, v_text);
      left_out := left_out || v_name::text;
      continue;
    end if;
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
  v_untouchable text[] := '{}';
begin
  select * into v_table from unwind.tracked_table where table_oid = tg_relid;
  if not found then
    raise exception 'Unwind cannot record this change to %.%', tg_table_schema, tg_table_name
      using hint = 'The table has Unwind triggers but is not registered. Run unwind.track again.';
  end if;

  -- This runs for every row, so it first asks for any cast that PostgreSQL didn't bring along. Many
  -- databases have none. Only a question as simple as this one is answered from an index, and two
  -- separate ifs keep PostgreSQL from preparing the second question each time.
  if (select c.castsource from pg_cast c where c.castsource >= 16384 order by c.castsource limit 1)
    is not null
  then
    if exists (
      select from pg_cast c join pg_proc p on p.oid = c.castfunc join pg_language l on l.oid = p.prolang
      where c.castsource >= 16384 and c.casttarget in ('json'::regtype, 'jsonb'::regtype)
        -- Extensions such as hstore bring along one that is written in C.
        and l.lanname not in ('c', 'internal')
    ) then
      v_untouchable := unwind.untouchable_columns(tg_relid);
    end if;
  end if;

  -- What the app may save must never fail because of the log.
  begin
    if v_untouchable <> '{}' then
      raise data_exception;
    end if;
    if tg_op <> 'INSERT' then
      v_old := to_jsonb(old);
    end if;
    if tg_op <> 'DELETE' then
      v_new := to_jsonb(new);
    end if;
  exception when data_exception or program_limit_exceeded then
    if tg_op <> 'INSERT' then
      select r.cells, r.left_out into v_old, v_left_out from unwind.recordable(old, v_untouchable) r;
    end if;
    if tg_op <> 'DELETE' then
      select r.cells, v_left_out || r.left_out into v_new, v_left_out
      from unwind.recordable(new, v_untouchable) r;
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

revoke all on function
  unwind.recordable(anyelement, text[]), unwind.gains_nothing(oid), unwind.is_harmless(oid), unwind.foreign_code(text[]),
  unwind.foreign_code_now(text[]), unwind.trust_code(text, text, text), unwind.distrust_code(text),
  unwind.untouchable_columns(oid)
  from public;
grant execute on function
  unwind.recordable(anyelement, text[]), unwind.gains_nothing(oid), unwind.is_harmless(oid), unwind.foreign_code(text[]),
  unwind.foreign_code_now(text[]), unwind.current_action()
  to unwind_operator;
