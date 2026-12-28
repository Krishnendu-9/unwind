-- Checks a rule and returns the joined columns of a copy rule. Used for new rules, and for
-- suggestions, which nobody has checked before.
create function unwind.check_rule(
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
  if p_kind <> 'copy' then
    return null;
  end if;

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
  return v_join;
end $$;

create or replace function unwind.add_rule(
  p_kind text,
  p_table regclass,
  p_column text,
  p_source_table regclass default null,
  p_source_column text default null,
  p_join jsonb default null,
  p_min_value numeric default null,
  p_created_by text default null
) returns bigint
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_join jsonb := unwind.check_rule(
    p_kind, p_table, p_column, p_source_table, p_source_column, p_join, p_min_value);
  v_id bigint;
begin
  insert into unwind.rule (
    kind, table_name, column_name, source_table, source_column, join_map, min_value,
    created_by, approved_by, approved_at
  )
  values (
    p_kind, unwind.qualified_name(p_table), p_column, unwind.qualified_name(p_source_table),
    p_source_column, v_join, p_min_value,
    coalesce(p_created_by, session_user), coalesce(p_created_by, session_user), now()
  )
  returning id into v_id;
  return v_id;
end $$;

-- Approves a suggested or rejected rule, or rejects a suggested or approved one.
create function unwind.decide_rule(p_id bigint, p_status text, p_by text default null) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  r unwind.rule;
  v_table text;
begin
  select * into r from unwind.rule where id = p_id for update;
  if not found then
    raise exception 'There is no rule %', p_id;
  end if;
  if r.status = p_status then
    raise exception 'Rule % is already %', p_id, p_status;
  end if;
  if p_status = 'approved' then
    foreach v_table in array array_remove(array[r.table_name, r.source_table], null) loop
      if to_regclass(v_table) is null then
        raise exception 'There is no table %', v_table;
      end if;
    end loop;
    r.join_map := unwind.check_rule(r.kind, r.table_name::regclass, r.column_name,
      r.source_table::regclass, r.source_column, r.join_map, r.min_value);
  end if;
  update unwind.rule
  set status = p_status,
    join_map = r.join_map,
    approved_by = case when p_status = 'approved' then coalesce(p_by, session_user) end,
    approved_at = case when p_status = 'approved' then now() end
  where id = p_id;
end $$;

revoke all on function
  unwind.check_rule(text, regclass, text, regclass, text, jsonb, numeric),
  unwind.decide_rule(bigint, text, text)
  from public;
grant execute on function
  unwind.check_rule(text, regclass, text, regclass, text, jsonb, numeric),
  unwind.decide_rule(bigint, text, text)
  to unwind_operator;
