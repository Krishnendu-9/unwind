import type pg from 'pg';

/**
 * Finds places where the log for a row doesn't fit together. In log order, every change must start
 * from what the change before it left behind, and the last one must match the table.
 */
export async function findBrokenHistory(pool: pg.Pool, table: string): Promise<object[]> {
  const { rows } = await pool.query<{ id: string; pk: object; problem: string }>(
    `with ordered as (
       select id, pk, op, old_row, new_row,
              lag(new_row) over history as previous, lag(id) over history as previous_id,
              lead(id) over history is null as is_last
       from unwind.change where table_name = $1::regclass::text or table_name = 'public.' || $1
       window history as (partition by pk order by id)
     )
     select o.id, o.pk, 'does not follow the change before it' as problem from ordered o
     where o.previous_id is not null and o.old_row is distinct from o.previous
     union all
     select o.id, o.pk, 'is not what the table holds' from ordered o
     left join ${table} t on o.pk = jsonb_build_object('id', t.id)
     where o.is_last and o.new_row is distinct from to_jsonb(t)`,
    [table],
  );
  return rows;
}
