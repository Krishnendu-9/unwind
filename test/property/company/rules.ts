import type { NewRule } from '@unwind/core';

const ignore: NewRule = { kind: 'ignore', table: 'items', column: 'updated_at' };

const counters: NewRule[] = [
  { kind: 'counter', table: 'stock_levels', column: 'on_hand' },
  { kind: 'counter', table: 'stock_levels', column: 'reserved' },
  { kind: 'counter', table: 'customers', column: 'balance' },
  { kind: 'counter', table: 'invoices', column: 'paid' },
];

const copy = (target: string, source: string, via: string): NewRule => {
  const [table = '', column = ''] = target.split('.');
  const [sourceTable = '', sourceColumn = ''] = source.split('.');
  return { kind: 'copy', table, column, sourceTable, sourceColumn, via: [via] };
};

const orderCopies = [
  copy('sales_orders.tax_rate', 'regions.tax_rate', 'region_id'),
  copy('sales_orders.payment_days', 'customers.payment_days', 'customer_id'),
];

/** What the people who set Unwind up may have told it. None can say how a total is calculated. */
export const RULE_SETS = {
  /** What a careful person would add. The region that an order copies was overlooked, and stays so. */
  right: [
    ignore,
    ...counters,
    ...orderCopies,
    copy('sales_order_lines.unit_price', 'items.price', 'item_id'),
    copy('sales_order_lines.unit_cost', 'items.cost', 'item_id'),
    copy('purchase_order_lines.unit_cost', 'items.cost', 'item_id'),
  ],
  /** Nobody took the time. */
  missing: [ignore],
  /** Mistakes that are easy to make: a price taken for a counter, and price and cost mixed up. */
  wrong: [
    ignore,
    ...counters,
    ...orderCopies,
    { kind: 'counter', table: 'items', column: 'price' },
    copy('sales_order_lines.unit_price', 'items.cost', 'item_id'),
    copy('sales_order_lines.unit_cost', 'items.price', 'item_id'),
    copy('purchase_order_lines.unit_cost', 'items.price', 'item_id'),
  ],
} satisfies Record<string, NewRule[]>;

export type RuleSet = keyof typeof RULE_SETS;
