import type pg from 'pg';

/**
 * Writes a past into the log of the demo shop: orders that each took some products from the stock,
 * spread evenly over some days until now. Really placing millions of them would take hours. What is
 * in the log already becomes older than all of it. The shop's own tables aren't changed.
 */
export async function fillLog(
  pool: pg.Pool,
  { actions, items, days }: { actions: number; items: number; days: number },
): Promise<void> {
  await pool.query(
    `update unwind.action set created_at = created_at - make_interval(days => $1),
       xact_start = xact_start - make_interval(days => $1)`,
    [days + 1],
  );
  await pool.query('update unwind.change set created_at = created_at - make_interval(days => $1)', [
    days + 1,
  ]);
  const { rows } = await pool.query<{ last: string; products: string; customers: string }>(
    `select (select coalesce(max(id), 0) from unwind.action) as last,
            (select count(*) from products) as products, (select count(*) from customers) as customers`,
  );
  const { last = 0, products = 0, customers = 0 } = rows[0] ?? {};
  // No real transaction has such a high number.
  await pool.query(
    `insert into unwind.action (txid, xact_start, label, actor, source, db_user, created_at)
     select (n + 1000000000)::text::xid8, at, 'Order ' || n, 'customer ' || 1 + n % $3, 'app', 'shop_app', at
     from generate_series(1, $1::int) n
     cross join lateral (select now() - make_interval(days => $2) * (1 - n / $1::float8) as at) t
     order by n`,
    [actions, days, customers],
  );
  await pool.query(
    `insert into unwind.change
       (action_id, table_name, op, pk, old_row, new_row, changed_cols, schema_version, created_at)
     select a.id, 'public.' || w.what, w.op, jsonb_build_object('id', w.id), w.before, w.after,
       case when w.op = 'U' then '{stock}'::text[] end, 1, a.created_at
     from generate_series(1, $2::int) n
     join unwind.action a on a.id = $1::bigint + n
     cross join generate_series(0, $5::int) k
     cross join lateral (select 1 + (n::bigint * 7919 + k * 104729) % $3::bigint as product) p
     cross join lateral (
       select jsonb_build_object('id', product, 'name', 'Shoe ' || product, 'category', 'shoes',
         'description', '', 'price', 10.00, 'updated_at', a.created_at) as shoe) s
     cross join lateral (
       select 'orders' as what, 'I' as op, n as id, null::jsonb as before,
         jsonb_build_object('id', n, 'customer_id', 1 + n % $4::bigint, 'product_id', product,
           'quantity', 1, 'unit_price', 10.00) as after
       where k = 0
       union all
       select 'products', 'U', product, shoe || jsonb_build_object('stock', n + 1),
         shoe || jsonb_build_object('stock', n)
       where k > 0) w
     order by n, k`,
    [last, actions, products, customers, items],
  );
  await pool.query('analyze unwind.action, unwind.change');
}
