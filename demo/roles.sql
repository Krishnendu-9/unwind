-- Two users with only the rights they need. The names and passwords are for this demo only.
-- Users belong to the whole server. Someone else may create them at the same moment, so this doesn't look
-- first, but tries.
do $$ begin
  create role shop_app login password 'shop_app';
exception when duplicate_object or unique_violation then null;
end $$;
do $$ begin
  create role unwind_web login password 'unwind_web';
exception when duplicate_object or unique_violation then null;
end $$;

-- The shop changes its own tables and reports what it refused. It can't read or change the log.
grant select, insert, update, delete on products, customers, orders to shop_app;
do $$ begin
  grant unwind_app to shop_app;
exception when unique_violation then null;
end $$;

-- Unwind reads the log, and changes the shop's tables when it undoes something.
grant select, insert, update, delete on products, customers, orders to unwind_web;
do $$ begin
  grant unwind_operator to unwind_web;
exception when unique_violation then null;
end $$;
