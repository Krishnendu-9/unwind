-- Removing old or personal data from the log. These functions run as the caller, who must be a
-- member of unwind_owner. The operator, who undoes things, can't remove history.

create index on unwind.action (undoes_action_id) where undoes_action_id is not null;
create index on unwind.undo_run (target_action_id);
create index on unwind.undo_run (undo_action_id);

-- That something was erased, but not whose data it was.
create table unwind.erasure (
  id bigint generated always as identity primary key,
  -- The action that lost some of its changes. Null if there were none, or if it was pruned since.
  action_id bigint references unwind.action (id) on delete set null,
  table_name text not null,
  changes int not null,
  erased_by text not null,
  created_at timestamptz not null default now()
);
create index on unwind.erasure (action_id);

-- Deletes actions that ended before the given age, with everything that belongs to them.
--
-- Going by date alone would be wrong. A long transaction can start before a mistake and change the
-- same row after it. If its action were deleted and the mistake kept, that later change would be
-- forgotten. So an action only goes if all its changes come before everything that is kept.
create function unwind.prune(p_older_than interval)
returns table (actions bigint, changes bigint)
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_cutoff timestamptz := now() - p_older_than;
  v_first_kept bigint;
  v_first_kept_action bigint;
  v_ids bigint[];
begin
  -- A transaction that is still open can't be seen here, so there must be time for it to finish.
  if p_older_than is null or p_older_than < interval '1 hour' then
    raise exception 'Only actions that are at least an hour old can be pruned';
  end if;

  select min(c.id), min(c.action_id) into v_first_kept, v_first_kept_action
  from unwind.change c
  where c.action_id in (select r.action_id from unwind.change r where r.created_at >= v_cutoff);

  select coalesce(array_agg(a.id), '{}') into v_ids
  from unwind.action a
  where a.created_at < v_cutoff
    and not exists (
      select from unwind.change c where c.action_id = a.id and c.id >= v_first_kept
    )
    -- An undo whose changes were all erased still says that its target was undone.
    and (a.id < v_first_kept_action or v_first_kept_action is null
      or exists (select from unwind.change c where c.action_id = a.id));

  delete from unwind.undo_run r where r.target_action_id = any (v_ids) or r.undo_action_id = any (v_ids);
  update unwind.action a set undoes_action_id = null
  where a.undoes_action_id = any (v_ids) and a.id <> all (v_ids);
  delete from unwind.targeted_column t where t.action_id = any (v_ids);
  delete from unwind.change c where c.action_id = any (v_ids);
  get diagnostics changes = row_count;
  delete from unwind.action a where a.id = any (v_ids);
  get diagnostics actions = row_count;

  -- Kept actions still need the warnings about everything since they began.
  select least(v_cutoff, min(a.xact_start)) into v_cutoff from unwind.action a;
  delete from unwind.uncovered_event e where e.created_at < v_cutoff;
  delete from unwind.refused_attempt f where f.created_at < v_cutoff;
  return next;
end $$;

-- Whether two keys are the same when written as text. A person types 7, and the log holds a number.
create function unwind.same_key(p_a jsonb, p_b jsonb) returns boolean
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select (select jsonb_object_agg(key, value) from jsonb_each_text(p_a))
    is not distinct from (select jsonb_object_agg(key, value) from jsonb_each_text(p_b))
$$;

-- Erases one row from the log: every old and new version of it, and what stored undo plans say
-- about it. The row itself, if it still exists, is not touched. The table needs its full name, such
-- as public.customers, because this function doesn't use the caller's search path.
create function unwind.forget(p_table text, p_pk jsonb, p_by text default null)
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
  select coalesce(sum(n.changes), 0), count(*) into forget.changes, forget.actions from noted n;
  if forget.changes = 0 then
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

revoke all on function
  unwind.prune(interval), unwind.same_key(jsonb, jsonb), unwind.forget(text, jsonb, text)
  from public;
grant select on unwind.erasure to unwind_operator;
