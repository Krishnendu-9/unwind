-- For a member of unwind_app to report that something was refused because of this row. It belongs in
-- a transaction of its own: the refused one is rolled back, and would take the report with it.
--
-- The key is stored as text, because the app may send "7" where the log has 7.
create function unwind.record_refusal(
  p_table regclass,
  p_pk jsonb,
  p_label text,
  p_reason text default null,
  p_actor text default null
) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_name text := unwind.qualified_name(p_table);
  v_columns text[] := unwind.primary_key(p_table);
  v_pk jsonb;
begin
  if v_columns is null then
    raise exception '% has no primary key', v_name;
  end if;
  select jsonb_object_agg(key, value) into v_pk
  from jsonb_each_text(p_pk) where value is not null and key = any (v_columns);
  -- A misspelt column would never match anything, and nobody would notice.
  if (select count(*) from jsonb_object_keys(v_pk)) <> cardinality(v_columns)
    or (select count(*) from jsonb_object_keys(p_pk)) <> cardinality(v_columns)
  then
    raise exception 'The primary key of % is %', v_name, array_to_string(v_columns, ', ');
  end if;
  insert into unwind.refused_attempt (label, actor, reason, refs, created_at)
  values (p_label, p_actor, p_reason, jsonb_build_object('table', v_name, 'pk', v_pk), clock_timestamp());
end $$;

create index on unwind.refused_attempt (created_at);

revoke all on function unwind.record_refusal(regclass, jsonb, text, text, text) from public;
grant usage on schema unwind to unwind_app;
grant execute on function unwind.record_refusal(regclass, jsonb, text, text, text) to unwind_app;
