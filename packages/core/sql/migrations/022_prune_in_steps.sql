-- Deleting old entries used to be one transaction, which also read everything that it kept. Now it
-- goes in steps from the oldest on, and each one reads little more than it deletes.
--
-- The queries below say "order by id limit n", and "limit 1" where "exists" would do. That way,
-- PostgreSQL uses the indexes whatever it believes about the numbers. It is easily wrong about a log
-- that is always growing at one end and shrinking at the other.

drop function unwind.prune(interval);
drop function unwind.prune_entries(interval);

create function unwind.prune_cutoff(p_older_than interval) returns timestamptz
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
begin
  -- A transaction that is still open can't be seen here, so there must be time for it to finish.
  if p_older_than is null or p_older_than < interval '1 hour' then
    raise exception 'Only actions that are at least an hour old can be pruned';
  end if;
  return now() - p_older_than;
end $$;

-- Where the log can be cut: every action has its changes either all before this entry or all from
-- here on. Whatever came after an entry that stays then stays too, so no preview can miss something.
-- Looks at about p_most entries, or at more if one action has that many. The cut is null if nothing
-- can go, and there are at most as many entries before it as were looked at.
create function unwind.find_cut(p_cutoff timestamptz, p_most bigint) returns table (cut bigint, looked_at bigint)
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare
  v_most bigint := p_most;
  v_oldest bigint;
  v_entry record;
  v_last boolean;
  v_first bigint;
begin
  select min(c.id) into v_oldest from unwind.change c;
  loop
    -- One by one, to stop at the first recent entry. If there is none, everything can go.
    cut := null;
    looked_at := 0;
    v_last := true;
    for v_entry in
      select c.id, c.created_at, row_number() over (order by c.id) as position
      from unwind.change c order by c.id limit v_most + 1
    loop
      cut := v_entry.id;
      looked_at := v_entry.position;
      v_last := v_entry.created_at >= p_cutoff;
      exit when v_last or v_entry.position > v_most;
      cut := cut + 1;
      v_last := true;
    end loop;
    loop
      -- An action that goes on after the cut moves it back to where it began.
      select min(a.first) into v_first
      from (
        select n.action_id, min(n.id) as first
        from (select c.action_id, c.id from unwind.change c where c.id < cut order by c.id limit looked_at) n
        group by 1
      ) a
      where (select c.id from unwind.change c where c.action_id = a.action_id and c.id >= cut limit 1)
        is not null;
      exit when v_first is null;
      cut := v_first;
    end loop;
    if cut > v_oldest then
      return next;
      return;
    end if;
    if v_last then
      cut := null;
      return next;
      return;
    end if;
    v_most := v_most * 2;
  end loop;
end $$;

-- Deletes the oldest actions, with everything that belongs to them. Once no more of them can go, it
-- also deletes what else is that old.
create function unwind.prune_entries(p_older_than interval, p_most bigint)
returns table (actions bigint, changes bigint, more boolean)
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_cutoff timestamptz := unwind.prune_cutoff(p_older_than);
  v_cut bigint;
  v_looked_at bigint;
  v_first_kept bigint;
  v_ids bigint[];
begin
  select f.cut, f.looked_at into v_cut, v_looked_at from unwind.find_cut(v_cutoff, p_most) f;
  more := v_cut is not null;
  if more then
    v_ids := array(
      select distinct n.action_id from (
        select c.action_id from unwind.change c where c.id < v_cut order by c.id limit v_looked_at) n);
  else
    -- Actions of which nothing is left. An undo like that still says that its target was undone, so
    -- it stays as long as anything older does.
    select min(c.action_id) into v_first_kept from unwind.change c;
    v_ids := array(
      select a.id from unwind.action a
      where a.created_at < v_cutoff and (a.id < v_first_kept or v_first_kept is null)
        and not exists (select from unwind.change c where c.action_id = a.id));
  end if;

  delete from unwind.undo_run r where r.target_action_id = any (v_ids) or r.undo_action_id = any (v_ids);
  update unwind.action a set undoes_action_id = null
  where a.undoes_action_id = any (v_ids) and a.id <> all (v_ids);
  delete from unwind.targeted_column t where t.action_id = any (v_ids);
  -- None of them has an entry after the cut. Saying so spares PostgreSQL from looking there.
  delete from unwind.change c where c.id < v_cut and c.action_id = any (v_ids);
  get diagnostics changes = row_count;
  delete from unwind.action a where a.id = any (v_ids);
  get diagnostics actions = row_count;

  if not more then
    -- Kept actions still need the warnings about everything since they began.
    select least(v_cutoff, min(a.xact_start)) into v_cutoff from unwind.action a;
    delete from unwind.uncovered_event e where e.created_at < v_cutoff;
    delete from unwind.refused_attempt f where f.created_at < v_cutoff;
  end if;
  return next;
end $$;

-- One step. Call this until there is no more, each time in a transaction of its own.
create function unwind.prune_step(p_older_than interval, p_most bigint default 50000)
returns table (actions bigint, changes bigint, more boolean)
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_removal bigint;
begin
  if p_most is null or p_most < 1 then
    raise exception 'A step needs at least one change';
  end if;
  v_removal := unwind.begin_removal('prune', format('everything older than %s', p_older_than), null);
  return query select p.* from unwind.prune_entries(p_older_than, p_most) p;
  perform unwind.end_removal(v_removal);
end $$;

-- What prune would delete.
create function unwind.count_old(p_older_than interval) returns table (actions bigint, changes bigint)
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare
  v_cutoff timestamptz := unwind.prune_cutoff(p_older_than);
  v_cut bigint;
  v_looked_at bigint;
  v_first_kept bigint;
begin
  -- No limit but the first recent entry, where all steps together end too.
  select f.cut, f.looked_at into v_cut, v_looked_at from unwind.find_cut(v_cutoff, 1000000000000000) f;
  select count(distinct n.action_id), count(*) into actions, changes
  from (select c.action_id from unwind.change c where c.id < v_cut order by c.id limit v_looked_at) n;

  select a.id into v_first_kept from unwind.action a
  where (select c.id from unwind.change c
    where c.action_id = a.id and c.id >= coalesce(v_cut, 0) limit 1) is not null
  order by a.id limit 1;
  actions := actions + (
    select count(*) from unwind.action a
    where a.created_at < v_cutoff and (a.id < v_first_kept or v_first_kept is null)
      and not exists (select from unwind.change c where c.action_id = a.id));
  return next;
end $$;

revoke all on function
  unwind.prune_cutoff(interval), unwind.find_cut(timestamptz, bigint),
  unwind.prune_entries(interval, bigint), unwind.prune_step(interval, bigint),
  unwind.count_old(interval)
  from public;
