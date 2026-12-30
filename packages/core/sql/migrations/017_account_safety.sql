-- Access tokens that run out, and large undos that two people have to agree on.

alter table unwind.account add column expires_at timestamptz;

drop function unwind.find_account(bytea);

-- Also finds a token that ran out, so that its owner can be told. Nobody else has it.
create function unwind.find_account(p_token_hash bytea)
returns table (name text, role text, expires_at timestamptz, expired boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.name, a.role, a.expires_at, coalesce(a.expires_at <= now(), false)
  from unwind.account a
  where a.token_hash = p_token_hash and a.removed_at is null
$$;

create or replace function unwind.has_accounts() returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select from unwind.account where removed_at is null and (expires_at is null or expires_at > now()))
$$;

-- An undo that somebody asked for, and that waits for somebody else.
create table unwind.undo_request (
  id bigint generated always as identity primary key,
  action_id bigint not null references unwind.action (id) on delete cascade,
  -- Exactly what was asked for. The items name rows, so they go once they aren't needed any more.
  fingerprint text not null,
  items jsonb,
  answers jsonb,
  requested_by text not null,
  requested_at timestamptz not null default now(),
  confirmed_by text,
  confirmed_at timestamptz,
  check ((confirmed_by is null) = (confirmed_at is null)),
  -- Whatever the server does, one person is never two.
  check (lower(confirmed_by) <> lower(requested_by))
);
create index on unwind.undo_request (action_id);

-- Whether an account can still be used, and may undo. Not for the operator, who can't list accounts.
create function unwind.may_undo(p_name text) returns boolean
language sql stable set search_path = pg_catalog, pg_temp as $$
  select exists (
    select from unwind.account
    where lower(name) = lower(p_name) and removed_at is null and role in ('operator', 'admin')
      and (expires_at is null or expires_at > now()))
$$;

-- The one request for this action that counts: the newest, for a day, while its author may undo.
create function unwind.find_undo_request(p_action bigint)
returns table (
  id bigint, fingerprint text, items jsonb, answers jsonb, requested_by text, requested_at timestamptz
)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select r.id, r.fingerprint, r.items, r.answers, r.requested_by, r.requested_at
  from (
    select * from unwind.undo_request where action_id = p_action order by id desc limit 1
  ) r
  where r.confirmed_by is null and r.requested_at > now() - interval '24 hours'
    and unwind.may_undo(r.requested_by)
$$;

create function unwind.request_undo(
  p_action bigint, p_fingerprint text, p_items jsonb, p_answers jsonb, p_by text
) returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_id bigint;
begin
  if not unwind.may_undo(p_by) then
    raise exception 'The account % may not undo anything', p_by;
  end if;
  -- Nobody can confirm the older ones any more.
  delete from unwind.undo_request where action_id = p_action and confirmed_by is null;
  insert into unwind.undo_request (action_id, fingerprint, items, answers, requested_by)
  values (p_action, p_fingerprint, p_items, p_answers, p_by)
  returning id into v_id;
  return v_id;
end $$;

-- Uses a request up. Returns false if somebody else was faster, or if this isn't a second person.
create function unwind.confirm_undo_request(p_id bigint, p_by text) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  update unwind.undo_request r
  set confirmed_by = p_by, confirmed_at = now(), items = null
  where r.id = p_id and r.confirmed_by is null and lower(r.requested_by) <> lower(p_by)
    and unwind.may_undo(p_by)
    and exists (select from unwind.find_undo_request(r.action_id) f where f.id = r.id);
  return found;
end $$;

revoke all on function
  unwind.find_account(bytea), unwind.may_undo(text), unwind.find_undo_request(bigint),
  unwind.request_undo(bigint, text, jsonb, jsonb, text), unwind.confirm_undo_request(bigint, text)
  from public;
grant execute on function
  unwind.find_account(bytea), unwind.find_undo_request(bigint),
  unwind.request_undo(bigint, text, jsonb, jsonb, text), unwind.confirm_undo_request(bigint, text)
  to unwind_operator;
grant select on unwind.undo_request to unwind_operator;
