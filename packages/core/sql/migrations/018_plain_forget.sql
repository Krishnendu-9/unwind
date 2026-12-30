-- Migration 016 made this function by replacing text in the one from migration 007. It does the same
-- as before, but can now be read and changed in one place.
create or replace function unwind.forget_entries(p_table text, p_pk jsonb, p_by text default null)
returns table (changes bigint, actions bigint, undo_plans bigint, still_exists boolean, related jsonb)
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_oid oid := to_regclass(p_table);
  v_table text := coalesce(unwind.qualified_name(to_regclass(p_table)), p_table);
  v_keys jsonb[];
  v_run record;
  v_ids text[];
begin
  if v_oid is null and not exists (select from unwind.change c where c.table_name = v_table) then
    raise exception 'There is no table %, and the log has none by that name', p_table
      using hint = 'Give the full name, such as public.customers, if the table was dropped.';
  end if;

  -- A row can have had several keys. All of them are followed.
  with recursive keys (pk) as (
    select p_pk
    union
    select k.pk
    from unwind.change c cross join lateral (values (c.pk), (c.new_pk)) k (pk)
    where c.table_name = v_table and unwind.same_key(k.pk, p_pk)
    union
    select k.pk
    from keys
    join unwind.change c on c.table_name = v_table and c.new_pk is not null
      and (c.pk = keys.pk or c.new_pk = keys.pk)
    cross join lateral (values (c.pk), (c.new_pk)) k (pk)
  )
  select array_agg(keys.pk) into v_keys from keys;

  -- Rows elsewhere in the log that pointed at this one. They may need erasing too.
  select coalesce(jsonb_object_agg(r.name, r.n), '{}') into related
  from (
    select c.table_name as name, count(distinct c.pk) as n
    from (
      select unwind.qualified_name(f.conrelid) as child, (
        select jsonb_object_agg(child.attname, parent.attname)
        from unnest(f.conkey, f.confkey) k (child_attnum, parent_attnum)
        join pg_attribute child on child.attrelid = f.conrelid and child.attnum = k.child_attnum
        join pg_attribute parent on parent.attrelid = f.confrelid and parent.attnum = k.parent_attnum
      ) as columns
      from pg_constraint f where f.contype = 'f' and f.confrelid = v_oid
    ) f
    join unwind.change c on c.table_name = f.child
    where exists (
      select from unnest(v_keys) wanted (pk)
      cross join lateral (values (c.old_row), (c.new_row)) v (cells)
      where v.cells is not null and (
        select bool_and(v.cells ->> j.key = wanted.pk ->> j.value) from jsonb_each_text(f.columns) j
      )
    ) and not (c.table_name = v_table and c.pk = any (v_keys))
    group by c.table_name
  ) r;

  with gone as (
    delete from unwind.change c
    where c.table_name = v_table and (c.pk = any (v_keys) or c.new_pk = any (v_keys))
    returning c.action_id
  ),
  noted as (
    insert into unwind.erasure (action_id, table_name, changes, erased_by)
    select g.action_id, v_table, count(*), coalesce(p_by, session_user) from gone g group by g.action_id
    returning erasure.changes
  )
  select coalesce(sum(n.changes), 0), count(*) into forget_entries.changes, forget_entries.actions from noted n;
  if forget_entries.changes = 0 then
    insert into unwind.erasure (table_name, changes, erased_by)
    values (v_table, 0, coalesce(p_by, session_user));
  end if;

  undo_plans := 0;
  for v_run in
    select r.id, r.plan, r.answers from unwind.undo_run r
    where exists (
      select from jsonb_array_elements(r.plan -> 'items') i
      where i ->> 'table' = v_table and (i ->> 'pk')::jsonb = any (v_keys))
  loop
    select array_agg(i ->> 'id') into v_ids from jsonb_array_elements(v_run.plan -> 'items') i
    where i ->> 'table' = v_table and (i ->> 'pk')::jsonb = any (v_keys);
    update unwind.undo_run r
    set plan = v_run.plan
      || jsonb_build_object(
        'items', (
          select coalesce(jsonb_agg(i order by n), '[]')
          from jsonb_array_elements(v_run.plan -> 'items') with ordinality e (i, n)
          where i ->> 'id' <> all (v_ids)),
        'groups', (
          select coalesce(jsonb_agg(g || jsonb_build_object('itemIds', (g -> 'itemIds') - v_ids)
            order by n), '[]')
          from jsonb_array_elements(v_run.plan -> 'groups') with ordinality e (g, n))),
      answers = v_run.answers - v_ids
    where r.id = v_run.id;
    undo_plans := undo_plans + 1;
  end loop;

  delete from unwind.refused_attempt f
  where f.refs ->> 'table' = v_table
    and exists (select from unnest(v_keys) key where unwind.same_key(f.refs -> 'pk', key));

  still_exists := false;
  if v_oid is not null and unwind.primary_key(v_oid) is not null then
    execute format(
      'select exists (select from %s t join (select k.* from unnest($1) key, jsonb_populate_record(null::%s, key) k) k on %s)',
      v_table, v_table,
      (select string_agg(format('t.%I = k.%I', col, col), ' and ') from unnest(unwind.primary_key(v_oid)) col)
    ) into still_exists using v_keys;
  end if;
  return next;
end $$;
