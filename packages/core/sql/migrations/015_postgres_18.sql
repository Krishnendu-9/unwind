-- What tables can do since PostgreSQL 18. The catalog only has some of these columns there, so they
-- are read through to_jsonb, which gives null on older servers.

-- PostgreSQL doesn't tell triggers the value of a virtual generated column: they see null. Such a
-- column is treated like one that a rule keeps out, so the log names it instead of claiming null.
create or replace function unwind.refresh_redacted(p_table text) returns void
language sql security definer set search_path = pg_catalog, pg_temp as $$
  update unwind.tracked_table t
  set redacted = wanted.columns
  from (
    select array(
      select a.attnum from unwind.tracked_table k
      join pg_attribute a on a.attrelid = k.table_oid and a.attnum > 0 and not a.attisdropped
      where k.table_name = p_table and (a.attgenerated = 'v' or exists (
        select from unwind.rule r
        where r.kind = 'redact' and r.status = 'approved'
          and r.table_name = k.table_name and r.column_name = a.attname))
      order by a.attnum) as columns
  ) wanted
  where t.table_name = p_table and t.redacted <> wanted.columns
$$;
select unwind.refresh_redacted(table_name) from unwind.tracked_table;

-- The check from before stays as it is, and gets a second one around it.
alter function unwind.check_rule(text, regclass, text, regclass, text, jsonb, numeric)
  rename to check_rule_columns;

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
  v_join jsonb := unwind.check_rule_columns(
    p_kind, p_table, p_column, p_source_table, p_source_column, p_join, p_min_value);
  v_name text;
begin
  if p_kind not in ('counter', 'copy') then
    return v_join;
  end if;
  -- Without these, a rule would be accepted and then never find anything.
  select format('%s.%I', unwind.qualified_name(u.oid), u.name) into v_name
  from (
    select p_table::oid, p_column
    union all select p_source_table::oid, p_source_column
    union all select p_table::oid, key from jsonb_each_text(v_join)
    union all select p_source_table::oid, value from jsonb_each_text(v_join)
  ) u (oid, name)
  join pg_attribute a on a.attrelid = u.oid and a.attname = u.name
  where a.attgenerated = 'v'
  limit 1;
  if v_name is not null then
    raise exception '% is a virtual generated column. PostgreSQL doesn''t tell triggers its value, so the log can''t hold what this rule needs', v_name
      using hint = 'A stored generated column works.';
  end if;

  select c.conname into v_name
  from pg_constraint c
  -- The period is always the last column.
  join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[cardinality(c.conkey)]
  where c.contype = 'f' and c.conrelid = p_table and c.confrelid = p_source_table
    and (to_jsonb(c) ->> 'conperiod')::boolean and v_join ? a.attname::text
  limit 1;
  if v_name is not null then
    raise exception 'The key % links periods that overlap, so it can''t tell which row a value was copied from', v_name;
  end if;
  return v_join;
end $$;

revoke all on function unwind.check_rule(text, regclass, text, regclass, text, jsonb, numeric) from public;
grant execute on function unwind.check_rule(text, regclass, text, regclass, text, jsonb, numeric)
  to unwind_operator;
