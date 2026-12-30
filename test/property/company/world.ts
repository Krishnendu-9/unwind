import { readFile } from 'node:fs/promises';
import { addRule, install, track } from '@unwind/core';
import type { PoolClient } from 'pg';
import { createTestDatabase } from '../../support/database.js';
import { Refused, Stage } from '../stage.js';
import type { History, Operation } from './history.js';
import { RULE_SETS, type RuleSet } from './rules.js';

const id = ['id'];

/** The company. Money that customers owe is in two places, as in many real systems. */
export class Company extends Stage<Operation, History> {
  readonly tables = [
    { name: 'regions', key: id },
    { name: 'staff', key: id },
    { name: 'suppliers', key: id },
    { name: 'categories', key: id },
    { name: 'items', key: id, ignored: ['updated_at'] },
    { name: 'warehouses', key: id },
    { name: 'stock_levels', key: ['item_id', 'warehouse_id'] },
    { name: 'price_lists', key: id },
    { name: 'price_list_items', key: ['item_id', 'price_list_id'] },
    { name: 'customers', key: id },
    { name: 'addresses', key: id },
    { name: 'sales_orders', key: id },
    { name: 'sales_order_lines', key: ['line_no', 'order_id'] },
    { name: 'shipments', key: id },
    { name: 'invoices', key: id },
    { name: 'payments', key: id },
    { name: 'purchase_orders', key: id },
    { name: 'purchase_order_lines', key: ['line_no', 'purchase_order_id'] },
  ];

  static async create(rules: RuleSet): Promise<Company> {
    const company = new Company(await createTestDatabase());
    const { pool } = company.db;
    await pool.query(await readFile('test/property/company/schema.sql', 'utf8'));
    await install(pool);
    for (const { name } of company.tables) {
      await track(pool, name);
    }
    for (const rule of RULE_SETS[rules]) {
      await addRule(pool, rule);
    }
    return company;
  }

  protected async setUp(): Promise<void> {
    await this.db.pool.query(`
      insert into regions values (1, 'North', 0.2), (2, 'South', 0.1);
      insert into staff values (1, 'Mira', 1, null), (2, 'Noor', 1, 1), (3, 'Omar', 2, 1);
      insert into suppliers values (1, 'Steel Ltd', 7), (2, 'Tools Ltd', 14);
      insert into categories values (1, 'All', null), (2, 'Fixings', 1), (3, 'Tools', 1);
      insert into items values
        (1, 2, 1, 'Bolt', 4, 10, true, '2026-01-01'), (2, 2, 1, 'Nut', 2, 5, true, '2026-01-01'),
        (3, 3, 2, 'Saw', 9.99, 20, true, '2026-01-01'), (4, 3, 2, 'Drill', 20, 40, true, '2026-01-01');
      insert into warehouses values (1, 1, 'Harbour'), (2, 2, 'Airport');
      insert into stock_levels select i, w, 30, 0 from generate_series(1, 4) i, generate_series(1, 2) w;
      insert into price_lists values (1, 'Partners');
      insert into price_list_items values (1, 1, 9), (1, 2, 4);
      insert into customers values
        (1, 'asha@example.test', 1, 2, null, 30, 1000, 0), (2, 'ben@example.test', 2, 3, null, 14, 1000, 24),
        (3, 'chen@example.test', 1, 2, 1, 60, 5000, 0);
      insert into addresses values (1, 1, 'Pune'), (2, 2, 'Kochi'), (3, 3, 'Delhi');
      insert into sales_orders values (1, 1, 1, 'open', 30, 0.2), (2, 2, 2, 'shipped', 14, 0.1);
      update stock_levels set reserved = 2 where item_id = 1 and warehouse_id = 1;
      insert into sales_order_lines values (1, 1, 1, 1, 2, 10, 4), (2, 1, 4, 2, 1, 40, 20);
      insert into shipments values (1, 2, 'Fast');
      insert into invoices values (1, 2, 44, 20);
      insert into payments values (1, 1, 20);
      insert into purchase_orders values (1, 1, 1, 'open');
      insert into purchase_order_lines values (1, 1, 2, 10, 2)`);
  }

  protected async perform(
    tx: PoolClient,
    operation: Operation,
    index: number,
    { operations }: History,
  ): Promise<void> {
    await perform(tx, operation, index, (kind, first, n) => {
      const asked = operations.flatMap((other, i) =>
        other.kind === kind && i < index ? [100 + i] : [],
      );
      const all = [...first, ...asked];
      return all[n % all.length] ?? 0;
    });
  }
}

/** The n-th order or purchase order that was asked for, whether it was accepted or not. */
type Find = (kind: 'placeOrder' | 'buyFromSupplier', first: readonly number[], n: number) => number;

const ORDERS = [1, 2];
const PURCHASES = [1];

/** New rows are numbered by the operation's place in the history, so that both worlds agree. */
async function perform(
  tx: PoolClient,
  operation: Operation,
  index: number,
  find: Find,
): Promise<void> {
  const next = 100 + index;
  /** Runs a statement, and refuses because of this row if it finds nothing. */
  const must = async <T extends object>(
    table: string,
    pk: Record<string, number>,
    sql: string,
    values: unknown[],
  ): Promise<T> => {
    const { rowCount, rows } = await tx.query<T>(sql, values);
    if (rowCount === 0) {
      throw new Refused({ table, pk });
    }
    return rows[0] ?? ({} as T);
  };
  const stock = (
    item: number,
    warehouse: number,
    onHand: number,
    reserved: number,
  ): Promise<object> =>
    must(
      'stock_levels',
      { item_id: item, warehouse_id: warehouse },
      `update stock_levels set on_hand = on_hand + $3, reserved = reserved + $4
       where item_id = $1 and warehouse_id = $2
         and on_hand + $3 >= reserved + $4 and reserved + $4 >= 0`,
      [item, warehouse, onHand, reserved],
    );
  const inItems = (sql: string, item: number, value: unknown): Promise<object> =>
    must(
      'items',
      { id: item },
      `update items set ${sql}, updated_at = '2026-01-02' where id = $1`,
      [item, value],
    );
  const inCustomers = (sql: string, customer: number, value: unknown): Promise<object> =>
    must('customers', { id: customer }, `update customers set ${sql} where id = $1`, [
      customer,
      value,
    ]);
  const linesOf = async (
    order: number,
  ): Promise<{ item: number; warehouse: number; quantity: number }[]> =>
    (
      await tx.query<{ item: number; warehouse: number; quantity: number }>(
        `select item_id as item, warehouse_id as warehouse, quantity from sales_order_lines
         where order_id = $1 order by line_no`,
        [order],
      )
    ).rows;
  /** Moves an order on, if it is where it should be. */
  const setStatus = (order: number, from: string, to: string): Promise<object> =>
    must(
      'sales_orders',
      { id: order },
      'update sales_orders set status = $3 where id = $1 and status = $2',
      [order, from, to],
    );

  switch (operation.kind) {
    case 'setPrice':
      await inItems('price = $2', operation.item, operation.price);
      return;
    case 'setCost':
      await inItems('cost = $2', operation.item, operation.cost);
      return;
    case 'retireItem':
      await inItems('active = $2', operation.item, false);
      return;
    case 'renameItem':
      await inItems('name = $2', operation.item, operation.name);
      return;
    case 'bulkSetPrice':
      await tx.query(
        `update items set price = price * $2::numeric, updated_at = '2026-01-02' where category_id = $1`,
        [operation.category, operation.factor],
      );
      return;
    case 'setListPrice':
      await tx.query(
        'update price_list_items set price = $2 where price_list_id = 1 and item_id = $1',
        [operation.item, operation.price],
      );
      return;
    case 'setTaxRate':
      await tx.query('update regions set tax_rate = $2 where id = $1', [
        operation.region,
        operation.rate,
      ]);
      return;
    case 'setPaymentDays':
      await inCustomers('payment_days = $2', operation.customer, operation.days);
      return;
    case 'setCreditLimit':
      await inCustomers('credit_limit = $2', operation.customer, operation.limit);
      return;
    case 'blockCustomer':
      await inCustomers('blocked = $2', operation.customer, operation.blocked);
      return;
    case 'moveCustomer':
      await inCustomers('region_id = $2', operation.customer, operation.region);
      await tx.query('update addresses set city = $2 where customer_id = $1', [
        operation.customer,
        operation.city,
      ]);
      return;
    case 'addCustomer': {
      const { rowCount } = await tx.query(
        `insert into customers (id, email, region_id, account_manager_id, credit_limit)
         select $1, $2, 1, (select min(id) from staff), 1000 on conflict (email) do nothing`,
        [next, operation.email],
      );
      if (rowCount === 0) {
        throw new Refused();
      }
      await tx.query("insert into addresses values ($1, $1, 'Pune')", [next]);
      return;
    }
    case 'deleteCustomer':
      // Their address goes too. Whoever has ordered something has to stay.
      await must(
        'customers',
        { id: operation.customer },
        `delete from customers c where id = $1
         and not exists (select from sales_orders where customer_id = c.id)`,
        [operation.customer],
      );
      return;
    case 'reassignCustomers':
      await must(
        'staff',
        { id: operation.to },
        `update customers set account_manager_id = $2 where account_manager_id = $1
         and exists (select from staff where id = $2)`,
        [operation.from, operation.to],
      );
      return;
    case 'staffLeaves':
      // Their customers and the people they manage are left without them.
      await must('staff', { id: operation.person }, 'delete from staff where id = $1', [
        operation.person,
      ]);
      return;
    case 'placeOrder': {
      const { customer, warehouse, items, quantity } = operation;
      await must(
        'customers',
        { id: customer },
        `insert into sales_orders (id, customer_id, region_id, payment_days, tax_rate)
         select $1, c.id, c.region_id, c.payment_days, r.tax_rate
         from customers c join regions r on r.id = c.region_id where c.id = $2 and not c.blocked`,
        [next, customer],
      );
      for (const [n, item] of items.entries()) {
        await must(
          'items',
          { id: item },
          `insert into sales_order_lines
           select $1, $2, i.id, $4, $5, coalesce(l.price, i.price), i.cost
           from items i join customers c on c.id = $6
           left join price_list_items l on l.price_list_id = c.price_list_id and l.item_id = i.id
           where i.id = $3 and i.active`,
          [next, n + 1, item, warehouse, quantity, customer],
        );
        await stock(item, warehouse, 0, quantity);
      }
      await must(
        'customers',
        { id: customer },
        `select from customers where id = $1 and credit_limit >= balance +
           (select sum(quantity * unit_price) from sales_order_lines where order_id = $2)`,
        [customer, next],
      );
      return;
    }
    case 'cancelOrder': {
      const order = find('placeOrder', ORDERS, operation.order);
      await setStatus(order, 'open', 'cancelled');
      for (const { item, warehouse, quantity } of await linesOf(order)) {
        await stock(item, warehouse, 0, -quantity);
      }
      return;
    }
    case 'shipOrder': {
      const order = find('placeOrder', ORDERS, operation.order);
      await setStatus(order, 'open', 'shipped');
      for (const { item, warehouse, quantity } of await linesOf(order)) {
        await stock(item, warehouse, -quantity, -quantity);
      }
      await tx.query("insert into shipments values ($1, $2, 'Fast')", [next, order]);
      return;
    }
    case 'invoiceOrder': {
      const order = find('placeOrder', ORDERS, operation.order);
      const { total, customer } = await must<{ total: string; customer: number }>(
        'sales_orders',
        { id: order },
        `insert into invoices (id, order_id, total)
         select $1, o.id, round(sum(l.quantity * l.unit_price) * (1 + o.tax_rate), 2)
         from sales_orders o join sales_order_lines l on l.order_id = o.id
         where o.id = $2 and o.status = 'shipped'
           and not exists (select from invoices where order_id = o.id)
         group by o.id
         returning total, (select customer_id from sales_orders where id = order_id) as customer`,
        [next, order],
      );
      await inCustomers('balance = balance + $2', customer, total);
      return;
    }
    case 'payInvoice': {
      const order = find('placeOrder', ORDERS, operation.order);
      const { invoice, customer } = await must<{ invoice: number; customer: number }>(
        'invoices',
        { id: order },
        `update invoices i set paid = paid + $2 from sales_orders o
         where o.id = i.order_id and i.order_id = $1 and paid + $2 <= total
         returning i.id as invoice, o.customer_id as customer`,
        [order, operation.amount],
      );
      await tx.query('insert into payments values ($1, $2, $3)', [next, invoice, operation.amount]);
      await inCustomers('balance = balance - $2', customer, operation.amount);
      return;
    }
    case 'buyFromSupplier': {
      const { item, warehouse, quantity } = operation;
      await tx.query(
        'insert into purchase_orders select $1, supplier_id, $3 from items where id = $2',
        [next, item, warehouse],
      );
      await tx.query(
        'insert into purchase_order_lines select $1, 1, id, $3, cost from items where id = $2',
        [next, item, quantity],
      );
      return;
    }
    case 'receiveGoods': {
      const purchase = find('buyFromSupplier', PURCHASES, operation.purchase);
      const { item, warehouse, quantity } = await must<{
        item: number;
        warehouse: number;
        quantity: number;
      }>(
        'purchase_orders',
        { id: purchase },
        `update purchase_orders p set status = 'received' from purchase_order_lines l
         where p.id = $1 and l.purchase_order_id = p.id and p.status = 'open'
         returning l.item_id as item, p.warehouse_id as warehouse, l.quantity`,
        [purchase],
      );
      await stock(item, warehouse, quantity, 0);
      return;
    }
    case 'moveStock':
      await stock(operation.item, operation.from, -operation.quantity, 0);
      await stock(operation.item, 3 - operation.from, operation.quantity, 0);
      return;
    case 'countStock':
      await must(
        'stock_levels',
        { item_id: operation.item, warehouse_id: operation.warehouse },
        `update stock_levels set on_hand = $3
         where item_id = $1 and warehouse_id = $2 and reserved <= $3`,
        [operation.item, operation.warehouse, operation.total],
      );
  }
}
