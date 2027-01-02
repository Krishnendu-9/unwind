-- The confirmation by a second person is written by the statement that records the undo. So there is
-- never one without the other, and if an undo fails, the request still waits. It is sealed too, so
-- nobody can change afterwards who asked and who confirmed.

alter table unwind.undo_request
  -- Null for what was confirmed before this migration. Those aren't sealed.
  add column undo_run_id bigint references unwind.undo_run (id) on delete cascade,
  add check (undo_run_id is null or confirmed_by is not null);
create unique index on unwind.undo_request (undo_run_id) where undo_run_id is not null;
-- The undo has the answers too, and `forget` only cleans them there.
update unwind.undo_request set answers = null where confirmed_by is not null;

drop function unwind.confirm_undo_request(bigint, text);
drop function unwind.finish_undo(bigint, jsonb, jsonb, text);

-- Marks the current transaction's action as the undo of p_target. p_request is what somebody else
-- asked for, and p_actor confirms. If that doesn't count, nothing of the undo does.
create function unwind.finish_undo(
  p_target bigint, p_plan jsonb, p_answers jsonb, p_actor text, p_request bigint default null
)
returns table (run_id bigint, undo_action_id bigint)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare
  v_action bigint;
  v_finished boolean;
  v_problem text;
  v_run bigint;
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
  insert into unwind.undo_run (target_action_id, undo_action_id, plan, answers, status, requested_by)
  values (p_target, v_action, p_plan, p_answers, 'applied', p_actor)
  returning id into v_run;

  if p_request is not null then
    update unwind.undo_request r
    set confirmed_by = p_actor, confirmed_at = now(), items = null, answers = null, undo_run_id = v_run
    where r.id = p_request and r.confirmed_by is null and lower(r.requested_by) <> lower(p_actor)
      and unwind.may_undo(p_actor)
      and exists (select from unwind.find_undo_request(p_target) f where f.id = r.id);
    if not found then
      raise exception 'The request for this undo doesn''t count any more, or % can''t confirm it', p_actor;
    end if;
  end if;
  return query select v_run, v_action;
end $$;

-- As before, with the confirmations at the end.
create or replace view unwind.log_entry (source, id, action_id, text) as
select 'action', a.id, a.id, jsonb_build_array(
    'action', a.id, a.txid::text, unwind.exact_time(a.xact_start), a.label, a.actor, a.source,
    a.db_user, unwind.exact_time(a.created_at), (
      select jsonb_agg(jsonb_build_array(t.table_name, t.column_name)
        order by t.table_name collate "C", t.column_name collate "C")
      from unwind.targeted_column t where t.action_id = a.id))::text
from unwind.action a
union all
select 'change', c.id, c.action_id, jsonb_build_array(
    'change', c.id, c.action_id, c.table_name, c.op, c.pk, c.new_pk, c.old_row, c.new_row,
    to_jsonb(c.changed_cols), c.schema_version, unwind.exact_time(c.created_at),
    to_jsonb(c.unrecorded))::text
from unwind.change c
union all
select 'undo', r.id, r.undo_action_id, jsonb_build_array(
    'undo', r.id, r.target_action_id, r.undo_action_id, r.plan, r.answers, r.status, r.requested_by,
    unwind.exact_time(r.created_at))::text
from unwind.undo_run r
union all
select 'event', e.id, null, jsonb_build_array(
    'event', e.id, e.kind, e.table_name, e.detail, e.txid::text, unwind.exact_time(e.created_at))::text
from unwind.uncovered_event e
union all
select 'removal', m.id, null, jsonb_build_array(
    'removal', m.id, m.kind, m.what, m.removed_by, m.db_user, m.entries, m.txid::text,
    unwind.exact_time(m.created_at))::text
from unwind.removal m
union all
select 'confirmation', q.id, null, jsonb_build_array(
    'confirmation', q.id, q.action_id, q.undo_run_id, q.fingerprint, q.requested_by,
    unwind.exact_time(q.requested_at), q.confirmed_by, unwind.exact_time(q.confirmed_at))::text
from unwind.undo_request q where q.undo_run_id is not null;

create or replace function unwind.add_seal(p_step int default 100000) returns table (added bigint, more boolean)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_open xid8;
  v_actions bigint[];
  v_last unwind.seal;
  v_seal unwind.seal;
begin
  if current_setting('transaction_isolation') <> 'read committed' or p_step is null or p_step < 1 then
    raise exception 'A seal has to be made at read committed, in steps of at least 1';
  end if;
  -- Seals take turns, also with prune, forget and scrub. The app doesn't use this table.
  lock table unwind.seal in exclusive mode;
  select * into v_last from unwind.seal order by id desc limit 1;

  -- In this order: whatever had ended by now is seen by the statements below.
  v_open := pg_snapshot_xmin(pg_current_snapshot());
  v_actions := array(
    select a.id from unwind.action a
    where not exists (
      select from unwind.sealed_entry s
      where s.source = 'action' and s.entry_id = a.id and s.salt is not null)
    order by a.id limit p_step);
  more := cardinality(v_actions) = p_step;

  v_seal.id := coalesce(v_last.id, 0) + 1;
  v_seal.oldest_open := case when more then null else v_open end;
  v_seal.created_at := clock_timestamp();
  select c.system_identifier::text into v_seal.server from pg_control_system() c;
  insert into unwind.seal (id, entries, entries_hash, server, created_at, hash)
  values (v_seal.id, 0, '', v_seal.server, v_seal.created_at, '');

  with entry as (
    select e.source, e.id, e.text from unwind.log_entry e
    where e.source = 'action' and e.id = any (v_actions)
    union all
    -- A change that is missing under the seal of its action was added later. That stays visible.
    select e.source, e.id, e.text from unwind.log_entry e
    where e.source = 'change' and e.action_id = any (v_actions)
    union all
    -- What a scrub or forget has changed.
    select e.source, e.id, e.text from unwind.log_entry e
    where e.source = 'change'
      and e.id in (select s.entry_id from unwind.sealed_entry s where s.source = 'change' and s.salt is null)
      and not exists (
        select from unwind.sealed_entry s
        where s.source = 'change' and s.entry_id = e.id and s.salt is not null)
    union all
    select e.source, e.id, e.text from unwind.log_entry e
    where e.source in ('undo', 'event', 'removal', 'confirmation') and not exists (
      select from unwind.sealed_entry s
      where s.source = e.source and s.entry_id = e.id and s.salt is not null)
  ),
  salted as materialized (select entry.*, gen_random_uuid() as salt from entry)
  insert into unwind.sealed_entry (seal_id, source, entry_id, salt, digest)
  select v_seal.id, s.source, s.id, s.salt, sha256(uuid_send(s.salt) || convert_to(s.text, 'UTF8'))
  from salted s
  -- Only happens if someone changed the lists. Verifying reports that, and new work is still sealed.
  on conflict (source, entry_id) where salt is not null do nothing;
  get diagnostics added = row_count;
  if added = 0 then
    delete from unwind.seal s where s.id = v_seal.id;
    return next;
    return;
  end if;

  v_seal.entries := added;
  select sha256(string_agg(convert_to(format('%s %s ', s.source, s.entry_id), 'UTF8') || s.digest, ''::bytea
    order by s.source collate "C", s.entry_id)) into v_seal.entries_hash
  from unwind.sealed_entry s where s.seal_id = v_seal.id;
  v_seal.hash := sha256(convert_to(format('unwind seal|%s|%s|%s|%s|%s|%s|%s', v_seal.id,
    encode(v_last.hash, 'hex'), v_seal.entries, encode(v_seal.entries_hash, 'hex'), v_seal.oldest_open,
    v_seal.server, unwind.exact_time(v_seal.created_at)), 'UTF8'));
  update unwind.seal s
  set entries = v_seal.entries, entries_hash = v_seal.entries_hash, oldest_open = v_seal.oldest_open,
    hash = v_seal.hash
  where s.id = v_seal.id;
  return next;
end $$;

create trigger removed after delete on unwind.undo_request
  referencing old table as old_rows for each statement execute function unwind.on_log_removed('confirmation');

create or replace function unwind.forget(p_table text, p_pk jsonb, p_by text default null)
returns table (changes bigint, actions bigint, undo_plans bigint, still_exists boolean, related jsonb)
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  -- Not whose data it was.
  v_removal bigint := unwind.begin_removal('forget', p_table, p_by);
begin
  -- Requests that still wait name rows too. Whoever asked can ask again.
  delete from unwind.undo_request r where r.confirmed_by is null;
  return query select f.* from unwind.forget_entries(p_table, p_pk, p_by) f;
  perform unwind.end_removal(v_removal);
end $$;

revoke all on function unwind.finish_undo(bigint, jsonb, jsonb, text, bigint) from public;
grant execute on function unwind.finish_undo(bigint, jsonb, jsonb, text, bigint) to unwind_operator;
