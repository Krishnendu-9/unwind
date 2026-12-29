-- Who may use the web page, and what they may do there. Only the server checks this. Someone with the
-- operator's own connection to the database doesn't need an account.
create table unwind.account (
  id bigint generated always as identity primary key,
  name text not null check (name = btrim(name) and length(name) between 1 and 100),
  role text not null check (role in ('viewer', 'operator', 'admin')),
  -- Of a random token, so nobody can find the token by trying. The token itself is never sent here.
  token_hash bytea not null unique check (octet_length(token_hash) = 32),
  created_by text,
  created_at timestamptz not null default now(),
  -- Removed accounts stay, because the log still has their names.
  removed_at timestamptz
);

-- Two names that differ only in capital letters would look like one person in the log.
create unique index account_name on unwind.account (lower(name)) where removed_at is null;

-- The operator can ask about one token at a time, but can't list, add or change accounts.
create function unwind.find_account(p_token_hash bytea) returns table (name text, role text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.name, a.role from unwind.account a
  where a.token_hash = p_token_hash and a.removed_at is null
$$;

create function unwind.has_accounts() returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select from unwind.account where removed_at is null)
$$;

revoke all on function unwind.find_account(bytea), unwind.has_accounts() from public;
grant execute on function unwind.find_account(bytea), unwind.has_accounts() to unwind_operator;
