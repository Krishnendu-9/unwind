-- Run by every install, as the installing user. Safe to repeat.
-- Roles belong to the whole server, so they may already exist from another database.
do $$
declare
  v_role text;
begin
  foreach v_role in array array['unwind_owner', 'unwind_operator', 'unwind_app', 'unwind_ai'] loop
    if not exists (select from pg_roles where rolname = v_role) then
      begin
        execute format('create role %I nologin', v_role);
      exception when duplicate_object or unique_violation then
        null; -- Another install created it at the same moment.
      end;
    end if;
  end loop;

  -- A superuser can already act as unwind_owner. Anyone else has to be a member.
  if not (select rolsuper from pg_roles where rolname = current_user) then
    execute format('grant unwind_owner to %I with inherit true, set true', current_user);
  end if;
end $$;

create schema if not exists unwind authorization unwind_owner;
