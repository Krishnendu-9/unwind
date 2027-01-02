-- An account can be limited to some tables. As with roles, only the server checks this.
alter table unwind.account
  -- Full names, as in the log. Null means all, also those that are tracked later.
  add column tables text[] check (cardinality(tables) > 0 and array_position(tables, null) is null),
  -- Rules decide about every table, and only an admin changes them.
  add constraint account_admin_sees_all check (role <> 'admin' or tables is null);

drop function unwind.find_account(bytea);

-- As before, with the tables.
create function unwind.find_account(p_token_hash bytea)
returns table (name text, role text, expires_at timestamptz, expired boolean, tables text[])
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.name, a.role, a.expires_at, coalesce(a.expires_at <= now(), false), a.tables
  from unwind.account a
  where a.token_hash = p_token_hash and a.removed_at is null
$$;

revoke all on function unwind.find_account(bytea) from public;
grant execute on function unwind.find_account(bytea) to unwind_operator;
