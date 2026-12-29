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

  -- Whoever manages rules can also store suggestions, but only by switching to the role for that.
  if not pg_has_role('unwind_operator', 'unwind_ai', 'set')
    or not pg_has_role('unwind_owner', 'unwind_ai', 'set') then
    begin
      grant unwind_ai to unwind_operator, unwind_owner with inherit false, set true;
    exception when insufficient_privilege then
      null; -- Everything except suggestions works without it.
    end;
  end if;

  -- A superuser can already act as unwind_owner. Anyone else has to be a member.
  if not (select rolsuper from pg_roles where rolname = current_user) then
    execute format('grant unwind_owner to %I with inherit true, set true', current_user);
  end if;
end $$;

create schema if not exists unwind authorization unwind_owner;
