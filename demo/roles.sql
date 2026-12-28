-- Two users with only the rights they need. The names and passwords are for this demo only.
do $$
begin
  if not exists (select from pg_roles where rolname = 'shop_app') then
    create role shop_app login password 'shop_app';
  end if;
  if not exists (select from pg_roles where rolname = 'unwind_web') then
    create role unwind_web login password 'unwind_web';
  end if;
end $$;

-- The shop changes its own tables and reports what it refused. It can't read or change the log.
grant select, insert, update, delete on products, customers, orders to shop_app;
grant unwind_app to shop_app;

-- Unwind reads the log, and changes the shop's tables when it undoes something.
grant select, insert, update, delete on products, customers, orders to unwind_web;
grant unwind_operator to unwind_web;
