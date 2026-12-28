create unique index rule_only_once on unwind.rule
  (kind, table_name, column_name, coalesce(source_table, ''), coalesce(source_column, ''))
  where status <> 'rejected';

-- Turns a row into column name -> JSON text. Clients that parse JSON turn numbers into doubles, and
-- text keeps every digit.
create function unwind.cells(p_row jsonb) returns jsonb
language sql immutable strict as $$
  select coalesce(jsonb_object_agg(key, value::text), '{}') from jsonb_each(p_row)
$$;

create function unwind.require_column(p_table regclass, p_column text) returns oid
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare
  v_type oid;
begin
  if not exists (select from unwind.tracked_table where table_oid = p_table) then
    raise exception '% is not tracked', unwind.qualified_name(p_table)
      using hint = 'Track the table before adding rules for it.';
  end if;
  select atttypid into v_type from pg_attribute
  where attrelid = p_table and attname = p_column and attnum > 0 and not attisdropped;
  if not found then
    raise exception '% has no column %', unwind.qualified_name(p_table), quote_ident(p_column);
  end if;
  return v_type;
end $$;

-- Adds an approved rule. For a copy rule without p_join, the foreign key between the two tables
-- says which rows belong together.
create function unwind.add_rule(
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
  v_type oid := unwind.require_column(p_table, p_column);
  v_join jsonb := p_join;
  v_keys bigint;
  v_pair record;
  v_id bigint;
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
  end if;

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

revoke all on function
  unwind.cells(jsonb),
  unwind.require_column(regclass, text),
  unwind.add_rule(text, regclass, text, regclass, text, jsonb, numeric, text)
  from public;
grant execute on function
  unwind.cells(jsonb),
  unwind.require_column(regclass, text),
  unwind.add_rule(text, regclass, text, regclass, text, jsonb, numeric, text)
  to unwind_operator;
grant insert, update on unwind.rule to unwind_operator;
