-- People can sign in with their company's account instead of a token. The server checks with the
-- company who somebody is, and this says which account of Unwind is theirs.
alter table unwind.account
  -- What the company calls them, such as an email address.
  add column sign_in text check (sign_in = btrim(sign_in) and length(sign_in) between 1 and 200),
  alter column token_hash drop not null,
  add constraint account_has_a_way_in check (token_hash is not null or sign_in is not null);

-- Otherwise one person could choose between two names.
create unique index account_sign_in on unwind.account (lower(sign_in)) where removed_at is null;

create function unwind.find_company_account(p_sign_in text)
returns table (name text, role text, tables text[])
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.name, a.role, a.tables from unwind.account a
  where lower(a.sign_in) = lower(p_sign_in) and a.removed_at is null
$$;

-- Only the token runs out. Whether somebody still works there is for the company to say.
create or replace function unwind.has_accounts() returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select from unwind.account
    where removed_at is null and (sign_in is not null or expires_at is null or expires_at > now()))
$$;

create or replace function unwind.may_undo(p_name text) returns boolean
language sql stable set search_path = pg_catalog, pg_temp as $$
  select exists (
    select from unwind.account
    where lower(name) = lower(p_name) and removed_at is null and role in ('operator', 'admin')
      and (sign_in is not null or expires_at is null or expires_at > now()))
$$;

revoke all on function unwind.find_company_account(text) from public;
grant execute on function unwind.find_company_account(text) to unwind_operator;
