-- What the operator needs to carry out an undo. These run as unwind_owner, so the operator can
-- record an undo without being able to edit the log.

-- Marks the current transaction's action as the undo of p_target.
create function unwind.finish_undo(p_target bigint, p_plan jsonb, p_answers jsonb, p_actor text)
returns table (run_id bigint, undo_action_id bigint)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare
  v_action bigint := unwind.current_action();
begin
  update unwind.action set undoes_action_id = p_target where id = v_action and source = 'unwind';
  if not found then
    raise exception 'This transaction has not carried out an undo';
  end if;
  return query
    insert into unwind.undo_run (target_action_id, undo_action_id, plan, answers, status, requested_by)
    values (p_target, v_action, p_plan, p_answers, 'applied', p_actor)
    returning id, undo_action_id;
end $$;

-- Records an attempt that changed nothing.
create function unwind.record_attempt(
  p_target bigint, p_status text, p_plan jsonb, p_answers jsonb, p_actor text
) returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_id bigint;
begin
  if p_status not in ('stale', 'failed') then
    raise exception 'An attempt that changed nothing is stale or failed, not %', p_status;
  end if;
  insert into unwind.undo_run (target_action_id, plan, answers, status, requested_by)
  values (p_target, p_plan, p_answers, p_status, p_actor)
  returning id into v_id;
  return v_id;
end $$;

revoke all on function
  unwind.finish_undo(bigint, jsonb, jsonb, text),
  unwind.record_attempt(bigint, text, jsonb, jsonb, text)
  from public;
grant execute on function
  unwind.current_action(),
  unwind.finish_undo(bigint, jsonb, jsonb, text),
  unwind.record_attempt(bigint, text, jsonb, jsonb, text)
  to unwind_operator;
