-- Seals show whether the log was changed afterwards. Each one covers the entries that are new since
-- the one before, and holds its hash. Sealing happens apart from the app's work, which never waits.

-- A removal on purpose: prune, forget or scrub.
create table unwind.removal (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('prune', 'forget', 'scrub')),
  what text not null,
  removed_by text not null,
  db_user text not null default session_user,
  -- How many sealed entries it deleted or changed.
  entries bigint not null default 0,
  txid xid8 not null default pg_current_xact_id(),
  created_at timestamptz not null default now()
);

create table unwind.seal (
  id bigint primary key,
  entries bigint not null,
  entries_hash bytea not null,
  -- All transactions before this one had ended. Null if there was more to seal at that moment.
  oldest_open xid8,
  -- Transaction numbers only count on the server that gave them.
  server text not null,
  created_at timestamptz not null default clock_timestamp(),
  -- Covers all of the above and the hash of the seal before.
  hash bytea not null,
  -- The removal after which nothing was left under this seal.
  emptied_in bigint references unwind.removal (id)
);

create table unwind.sealed_entry (
  seal_id bigint not null references unwind.seal (id),
  source text not null,
  entry_id bigint not null,
  digest bytea not null,
  -- Random, and part of what the digest was made from. It goes when the entry is removed. Without
  -- it, nobody can find out by trying what the entry said.
  salt uuid,
  removal_id bigint references unwind.removal (id)
);
create unique index on unwind.sealed_entry (source, entry_id) where salt is not null;
create index on unwind.sealed_entry (source, entry_id) where salt is null;
create index on unwind.sealed_entry (seal_id);
create index on unwind.sealed_entry (removal_id) where removal_id is not null;

create function unwind.exact_time(p_time timestamptz) returns text
language sql stable as $$
  select to_char(p_time at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
$$;

-- Everything that is sealed, as the text that its digest is made from. The text of what exists must
-- never change, or every old seal looks broken. New columns need a new source.
create view unwind.log_entry (source, id, action_id, text) as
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
from unwind.removal m;

-- Adds one seal. Returns how many entries it covers, and whether there are more to seal.
create function unwind.add_seal(p_step int default 100000) returns table (added bigint, more boolean)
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
    where e.source in ('undo', 'event', 'removal') and not exists (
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

-- Entries may only be deleted or changed by a transaction that has recorded a removal. For any other,
-- this does nothing, and so the entry no longer fits its seal.
create function unwind.on_log_removed() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_removal bigint;
begin
  select max(m.id) into v_removal from unwind.removal m
  where m.txid = pg_current_xact_id() and m.created_at = now();
  if v_removal is not null then
    update unwind.sealed_entry s set salt = null, removal_id = v_removal
    from old_rows o
    where s.source = tg_argv[0] and s.entry_id = o.id and s.salt is not null;
  end if;
  return null;
end $$;
create trigger removed after delete on unwind.action
  referencing old table as old_rows for each statement execute function unwind.on_log_removed('action');
create trigger removed after delete on unwind.change
  referencing old table as old_rows for each statement execute function unwind.on_log_removed('change');
create trigger changed after update on unwind.change
  referencing old table as old_rows for each statement execute function unwind.on_log_removed('change');
create trigger removed after delete on unwind.undo_run
  referencing old table as old_rows for each statement execute function unwind.on_log_removed('undo');
create trigger changed after update on unwind.undo_run
  referencing old table as old_rows for each statement execute function unwind.on_log_removed('undo');
create trigger removed after delete on unwind.uncovered_event
  referencing old table as old_rows for each statement execute function unwind.on_log_removed('event');

create function unwind.begin_removal(p_kind text, p_what text, p_by text) returns bigint
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_id bigint;
begin
  lock table unwind.seal in exclusive mode;
  insert into unwind.removal (kind, what, removed_by)
  values (p_kind, p_what, coalesce(p_by, session_user)) returning id into v_id;
  return v_id;
end $$;

create function unwind.end_removal(p_id bigint) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  update unwind.removal m
  set entries = (select count(*) from unwind.sealed_entry s where s.removal_id = p_id)
  where m.id = p_id;
  -- Without sealed entries there is nothing to explain.
  delete from unwind.removal m where m.id = p_id and m.entries = 0;

  -- Digests of removed entries only have to stay while others under the same seal need checking.
  -- Written so that every entry is read once, however wrong PostgreSQL's idea of the numbers is.
  with emptied as (
    select s.seal_id from unwind.sealed_entry s
    where s.seal_id = any (array(
      select distinct r.seal_id from unwind.sealed_entry r where r.removal_id = p_id))
    group by s.seal_id having count(s.salt) = 0
  ),
  gone as (
    delete from unwind.sealed_entry s using emptied e where s.seal_id = e.seal_id
  )
  update unwind.seal s set emptied_in = p_id from emptied e where s.id = e.seal_id;
end $$;

-- The functions from before do the work. These note that it was done.
alter function unwind.prune(interval) rename to prune_entries;
create function unwind.prune(p_older_than interval) returns table (actions bigint, changes bigint)
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_removal bigint :=
    unwind.begin_removal('prune', format('everything older than %s', p_older_than), null);
begin
  return query select p.* from unwind.prune_entries(p_older_than) p;
  perform unwind.end_removal(v_removal);
end $$;

-- This one uses its own name to refer to its results, so renaming it isn't enough.
do $$ begin
  execute replace(replace(pg_get_functiondef('unwind.forget(text, jsonb, text)'::regprocedure),
    'unwind.forget(', 'unwind.forget_entries('), 'forget.', 'forget_entries.');
end $$;
drop function unwind.forget(text, jsonb, text);
create function unwind.forget(p_table text, p_pk jsonb, p_by text default null)
returns table (changes bigint, actions bigint, undo_plans bigint, still_exists boolean, related jsonb)
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  -- Not whose data it was.
  v_removal bigint := unwind.begin_removal('forget', p_table, p_by);
begin
  return query select f.* from unwind.forget_entries(p_table, p_pk, p_by) f;
  perform unwind.end_removal(v_removal);
end $$;

alter function unwind.scrub(text, text) rename to scrub_entries;
create function unwind.scrub(p_table text, p_column text) returns table (changes bigint, undo_plans bigint)
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_removal bigint :=
    unwind.begin_removal('scrub', format('%s.%s', p_table, quote_ident(p_column)), null);
begin
  return query select s.* from unwind.scrub_entries(p_table, p_column) s;
  perform unwind.end_removal(v_removal);
end $$;

revoke all on function
  unwind.exact_time(timestamptz), unwind.add_seal(int), unwind.on_log_removed(),
  unwind.begin_removal(text, text, text), unwind.end_removal(bigint), unwind.prune(interval),
  unwind.forget_entries(text, jsonb, text),
  unwind.forget(text, jsonb, text), unwind.scrub(text, text)
  from public;
grant select on unwind.removal, unwind.seal, unwind.sealed_entry, unwind.log_entry to unwind_operator;
grant execute on function unwind.exact_time(timestamptz), unwind.add_seal(int) to unwind_operator;
