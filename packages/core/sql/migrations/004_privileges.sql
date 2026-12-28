-- New functions can be run by everyone unless that is taken away.
revoke all on all functions in schema unwind from public;

grant usage on schema unwind to unwind_operator, unwind_ai;

-- Later phases add the writes that the operator needs, together with the code that needs them.
grant select on all tables in schema unwind to unwind_operator;
grant execute on function
  unwind.schema_drift(), unwind.qualified_name(oid), unwind.primary_key(oid), unwind.table_layout(oid)
  to unwind_operator;

-- The AI role can add a suggestion and do nothing else. It can't read rules, the log or app tables.
alter table unwind.rule enable row level security;
create policy operator_all on unwind.rule to unwind_operator using (true) with check (true);
create policy ai_suggest on unwind.rule for insert to unwind_ai
  with check (status = 'suggested' and origin = 'ai');
grant insert on unwind.rule to unwind_ai;
