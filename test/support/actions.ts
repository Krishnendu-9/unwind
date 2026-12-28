import { runAction, type Plan } from '@unwind/core';
import type pg from 'pg';

/** Runs SQL as one labelled action and returns the action's id. */
export async function act(
  pool: pg.Pool,
  actor: string,
  label: string,
  sql: string,
): Promise<number> {
  return runAction(pool, { label, actor }, async (tx) => {
    await tx.query(sql);
    const { rows } = await tx.query<{ id: string }>(
      'select id from unwind.action where txid = pg_current_xact_id()',
    );
    return Number(rows[0]?.id);
  });
}

/** Reads the current price and stores it in a new order, like a shop does. */
export function placeOrder(customer: number, product: number): string {
  return `
    insert into orders (customer_id, product_id, unit_price)
    select ${customer}, id, price from products where id = ${product};
    update products set stock = stock - 1 where id = ${product};`;
}

/** A plan's items as short lines. */
export function outline({ items }: Pick<Plan, 'items'>): string[] {
  return items.map((item) => {
    const what = 'reason' in item ? `${item.kind} ${item.reason}` : item.kind;
    const column = 'column' in item ? ` ${item.column}` : '';
    return `${what} ${item.table.replace('public.', '')} ${item.pk}${column}`;
  });
}
