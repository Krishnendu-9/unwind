-- Anyone who can make the app refuse something can make it report that, as often as they like. The
-- reports must not fill the disk, and reading them must not slow down every preview.

-- Hours in which reports were not kept, so that a preview can say that it may not know all of them.
-- There is at most one row for each hour, so nothing has to remove them.
create table unwind.refusal_gap (
  hour timestamptz primary key
);
grant select on unwind.refusal_gap to unwind_operator;

create or replace function unwind.record_refusal(
  p_table regclass,
  p_pk jsonb,
  p_label text,
  p_reason text default null,
  p_actor text default null
) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  c_per_hour constant int := 10000;
  v_name text := unwind.qualified_name(p_table);
  v_columns text[] := unwind.primary_key(p_table);
  v_pk jsonb;
  v_first timestamptz;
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
  -- A shortened key would name another row.
  if octet_length(v_pk::text) > 10000 then
    raise exception 'This key of % is too long to be reported', v_name;
  end if;

  -- When the report that is this many before the next one was made. Counting ids instead of rows
  -- takes the same short time however many there are.
  select f.created_at into v_first from unwind.refused_attempt f
  where f.id <= (select max(l.id) from unwind.refused_attempt l) - c_per_hour + 1
  order by f.id desc limit 1;
  if v_first > clock_timestamp() - interval '1 hour' then
    -- No error, because the app has already refused something and is explaining that to a person.
    insert into unwind.refusal_gap (hour) values (date_trunc('hour', clock_timestamp(), 'UTC'))
    on conflict do nothing;
    return;
  end if;

  insert into unwind.refused_attempt (label, actor, reason, refs, created_at)
  values (left(p_label, 500), left(p_actor, 200), left(p_reason, 500),
    jsonb_build_object('table', v_name, 'pk', v_pk), clock_timestamp());
end $$;
