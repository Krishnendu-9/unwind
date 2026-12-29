-- An undo is only recorded if the log shows that it happened. The operator may call finish_undo
-- without going through our code, so what it says about its own work proves nothing. What the
-- triggers logged does, because the operator can't write that itself.

-- What an action did to each row, all its changes taken together. Follows a row to its new keys in
-- the same way as foldChanges in the planner, and like there, a row that was added and deleted again
-- is left out.
create function unwind.net_changes(p_action bigint)
returns table (
  table_name text,
  pk jsonb,
  current_pk jsonb,
  before_row jsonb,
  after_row jsonb,
  -- Columns that the log doesn't have for every change. They are in neither of the two rows.
  unrecorded text[],
  -- Columns that were given another value at least once.
  changed text[]
)
language plpgsql stable set search_path = pg_catalog, pg_temp set jit = off as $$
#variable_conflict use_column
declare
  -- For each change, in order: the previous one to the same row, and the first one to that row.
  v_previous int[];
  v_first int[] := '{}';
begin
  with numbered as (
    select row_number() over (order by c.id)::int as n, c.table_name, c.pk, c.new_pk
    from unwind.change c where c.action_id = p_action
  ),
  visits as (
    select n, table_name, pk as key, new_pk is not null as leaves, true as own from numbered
    union all
    select n, table_name, new_pk, false, false from numbered where new_pk is not null
  ),
  linked as (
    select n, own, case when not lag(leaves) over visit then lag(n) over visit end as previous
    from visits window visit as (partition by table_name, key order by n)
  )
  select array_agg(l.previous order by l.n) into v_previous from linked l where l.own;

  for i in 1 .. coalesce(cardinality(v_previous), 0) loop
    v_first[i] := coalesce(v_first[v_previous[i]], i);
  end loop;

  -- One pass without joining the changes to each other. PostgreSQL knows nothing yet about changes
  -- that were made a moment ago, and would choose a very slow way to join them.
  return query
    select r.table_name, r.pk, r.current_pk, r.before_row - m.cols, r.after_row - m.cols, m.cols,
      array(select distinct col from jsonb_array_elements(r.changed) part
        cross join jsonb_array_elements_text(part) col)
    from (
      select min(c.table_name) as table_name,
        (array_agg(c.pk) filter (where c.n = c.first))[1] as pk,
        (array_agg(coalesce(c.new_pk, c.pk)) filter (where c.n = c.last))[1] as current_pk,
        (array_agg(c.old_row) filter (where c.n = c.first))[1] as before_row,
        (array_agg(c.new_row) filter (where c.n = c.last))[1] as after_row,
        coalesce(jsonb_agg(c.unrecorded) filter (where c.unrecorded <> '{}'), '[]') as unrecorded,
        coalesce(jsonb_agg(c.changed_cols) filter (where c.changed_cols <> '{}'), '[]') as changed
      from (
        select n.*, max(n.n) over (partition by n.first) as last
        from (
          select o.*, v_first[o.n] as first
          from (
            select row_number() over (order by c.id)::int as n, c.*
            from unwind.change c where c.action_id = p_action
          ) o
        ) n
      ) c
      group by c.first
    ) r
    cross join lateral (
      select array(select distinct col from jsonb_array_elements(r.unrecorded) part
        cross join jsonb_array_elements_text(part) col) as cols
    ) m
    where r.before_row is not null or r.after_row is not null;
end $$;

-- What is wrong with the claim that p_undo undid p_target, or null if the log confirms it.
create function unwind.undo_problem(p_target bigint, p_undo bigint, p_plan jsonb, p_answers jsonb)
returns text
language sql stable set search_path = pg_catalog, pg_temp
-- For the same reason: nested loops would compare every row with every other one. Compiling the query
-- first would take several seconds, however small the undo is.
set enable_nestloop = off
set jit = off
as $$
  with target as materialized (
    -- A plan calls a deleted row by its old key, and any other row by its present one.
    select *, case when after_row is null then pk else current_pk end as plan_pk
    from unwind.net_changes(p_target)
  ),
  own as materialized (select * from unwind.net_changes(p_undo)),
  items as materialized (
    select n, i ->> 'table' as table_name, (i ->> 'pk')::jsonb as pk, i ->> 'column' as column_name,
      case i ->> 'kind'
        when 'note' then false
        when 'ask' then
          coalesce(p_answers ->> (i ->> 'id'), p_answers ->> (i ->> 'groupId'), 'keep') = 'restore'
        else true
      end as claimed,
      case i ->> 'kind' when 'ask' then i -> 'write' else i end as write
    from jsonb_array_elements(p_plan -> 'items') with ordinality e (i, n)
  ),
  -- Columns that an undo leaves alone without mentioning them.
  silent as materialized (
    select r.table_name, r.column_name, r.kind from unwind.rule r
    where r.status = 'approved' and r.kind in ('ignore', 'external')
    union all
    select t.table_name, a.attname::text, 'generated'
    from unwind.tracked_table t join pg_attribute a on a.attrelid = t.table_oid
    where a.attnum > 0 and a.attgenerated <> ''
  ),
  -- What the originals of copied values held before the action.
  corrected as materialized (
    select t.before_row -> r.source_column as value
    from unwind.rule r join target t on t.table_name = r.source_table
    where r.status = 'approved' and r.kind = 'copy'
      and t.before_row -> r.source_column <> t.after_row -> r.source_column
  ),
  claims as (
    select i.n, i.table_name, i.pk, i.write ->> 'kind' as kind, i.write ->> 'column' as col,
      -- What the undo did to the row, and what the action had done to it.
      o.pk is not null as written, o.before_row as o_before, o.after_row as o_after,
      o.unrecorded as o_unrecorded, o.changed as o_changed,
      t.pk is not null as in_target, t.before_row as t_before, t.after_row as t_after,
      (i.write ->> 'to')::jsonb as value
    from items i
    left join own o on o.table_name = i.table_name and o.pk = i.pk
      and (o.before_row is null) = (i.write ->> 'kind' = 'reinsert_row')
      and (o.after_row is null) = (i.write ->> 'kind' = 'delete_row')
    left join target t on t.table_name = i.table_name and t.plan_pk = i.pk
      and (t.after_row is null) = (i.write ->> 'kind' = 'reinsert_row')
      and (t.before_row is null) = (i.write ->> 'kind' = 'delete_row')
    where i.claimed
  ),
  -- After rows exchanged keys, the action can have several entries for one key. One has to match.
  unconfirmed as (
    select c.table_name, c.pk, c.col from claims c
    group by c.n, c.table_name, c.pk, c.col
    having not bool_or(coalesce(c.written and case c.kind
      when 'delete_row' then c.in_target
      when 'reinsert_row' then c.in_target and not exists (
        select from jsonb_each(c.t_before) b
        where b.value is distinct from c.o_after -> b.key and b.key <> all (c.o_unrecorded)
          and (c.table_name, b.key) not in (
            select s.table_name, s.column_name from silent s where s.kind <> 'external'))
      when 'restore_value' then
        (c.o_after -> c.col = c.value or (c.col = any (c.o_unrecorded) and c.col = any (c.o_changed)))
        and (c.t_before -> c.col = c.value or (
          c.value in (select o.value from corrected o)
          and exists (
            select from unwind.rule r where r.status = 'approved' and r.kind = 'copy'
              and r.table_name = c.table_name and r.column_name = c.col)))
      when 'reverse_delta' then case
        when jsonb_typeof(c.o_before -> c.col) = 'number' and jsonb_typeof(c.o_after -> c.col) = 'number'
          and jsonb_typeof(c.t_before -> c.col) = 'number' and jsonb_typeof(c.t_after -> c.col) = 'number'
        then (c.o_before ->> c.col)::numeric - (c.o_after ->> c.col)::numeric
          = (c.t_after ->> c.col)::numeric - (c.t_before ->> c.col)::numeric
      end
    end, false))
  ),
  -- A row that was added or deleted needs an item of its own. For a changed one, either the row or
  -- each changed value does.
  unmentioned as (
    select t.table_name, t.plan_pk as pk, null as col from target t
    where (t.before_row is null or t.after_row is null)
      and not exists (select from items i
        where i.table_name = t.table_name and i.pk = t.plan_pk and i.column_name is null)
      and not exists (select from items i
        where i.table_name = t.table_name and i.pk = t.current_pk and i.column_name is null)
    union all
    select t.table_name, t.plan_pk, c.col
    from target t
    cross join lateral (
      select a.key as col from jsonb_each(t.after_row) a
      where a.value is distinct from t.before_row -> a.key
      union all
      select u.col from unnest(t.unrecorded) u (col) where u.col = any (t.changed)
    ) c
    where t.before_row is not null and t.after_row is not null
      and not exists (select from silent s
        where s.table_name = t.table_name and s.column_name = c.col)
      and not exists (select from items i
        where i.table_name = t.table_name and i.pk = t.plan_pk and i.column_name = c.col)
      and not exists (select from items i
        where i.table_name = t.table_name and i.pk = t.plan_pk and i.column_name is null)
  )
  select case
    when p_target = p_undo or (p_plan -> 'action' ->> 'id') is distinct from p_target::text
      then format('this is not a plan for action %s', p_target)
    when not exists (select from claims) then 'nothing was put back'
    else coalesce(
      (select format('%s%s %s was not put back', u.col || ' of ', u.table_name, u.pk)
        from unconfirmed u order by u.table_name, u.pk, u.col limit 1),
      (select format('The plan says nothing about %s%s %s', u.col || ' of ', u.table_name, u.pk)
        from unmentioned u order by u.table_name, u.pk, u.col limit 1))
  end
$$;

-- Marks the current transaction's action as the undo of p_target.
create or replace function unwind.finish_undo(p_target bigint, p_plan jsonb, p_answers jsonb, p_actor text)
returns table (run_id bigint, undo_action_id bigint)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare
  v_action bigint;
  v_finished boolean;
  v_problem text;
begin
  select a.id, a.undoes_action_id is not null into v_action, v_finished
  from unwind.action a where a.id = unwind.current_action() and a.source = 'unwind';
  if not found then
    raise exception 'This transaction has not carried out an undo';
  end if;
  if v_finished then
    raise exception 'This transaction has already finished an undo';
  end if;
  v_problem := unwind.undo_problem(p_target, v_action, p_plan, p_answers);
  if v_problem is not null then
    raise exception 'The log does not confirm this undo of action %: %', p_target, v_problem;
  end if;

  update unwind.action set undoes_action_id = p_target where id = v_action;
  return query
    insert into unwind.undo_run (target_action_id, undo_action_id, plan, answers, status, requested_by)
    values (p_target, v_action, p_plan, p_answers, 'applied', p_actor)
    returning id, undo_action_id;
end $$;

-- As before, but nothing can be added to an undo that was already checked. Otherwise the mistake
-- could be put back in the same transaction.
create or replace function unwind.ensure_action() returns bigint
language plpgsql as $$
declare
  v_id bigint;
  v_finished boolean;
  v_source text := current_setting('unwind.source', true);
begin
  select a.id, a.undoes_action_id is not null into v_id, v_finished
  from unwind.action a where a.txid = pg_current_xact_id() and a.xact_start = now();
  if v_finished then
    raise exception 'This transaction has already finished an undo, so it can''t change anything more';
  end if;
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

revoke all on function
  unwind.net_changes(bigint), unwind.undo_problem(bigint, bigint, jsonb, jsonb)
  from public;
