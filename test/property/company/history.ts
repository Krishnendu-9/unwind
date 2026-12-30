import fc from 'fast-check';
import type { Script } from '../stage.js';

/**
 * What the staff of the company do. Orders, invoices and purchase orders are chosen by a number that
 * is counted over those that were ever asked for, so that it means the same one in both worlds.
 */
export type Operation =
  | { kind: 'setPrice'; item: number; price: string }
  | { kind: 'bulkSetPrice'; category: number; factor: string }
  | { kind: 'setCost'; item: number; cost: string }
  | { kind: 'setListPrice'; item: number; price: string }
  | { kind: 'retireItem'; item: number }
  | { kind: 'renameItem'; item: number; name: string }
  | { kind: 'setTaxRate'; region: number; rate: string }
  | { kind: 'setPaymentDays'; customer: number; days: number }
  | { kind: 'setCreditLimit'; customer: number; limit: string }
  | { kind: 'blockCustomer'; customer: number; blocked: boolean }
  | { kind: 'moveCustomer'; customer: number; region: number; city: string }
  | { kind: 'addCustomer'; email: string }
  | { kind: 'deleteCustomer'; customer: number }
  | { kind: 'reassignCustomers'; from: number; to: number }
  | { kind: 'staffLeaves'; person: number }
  | { kind: 'placeOrder'; customer: number; warehouse: number; items: number[]; quantity: number }
  | { kind: 'cancelOrder'; order: number }
  | { kind: 'shipOrder'; order: number }
  | { kind: 'invoiceOrder'; order: number }
  | { kind: 'payInvoice'; order: number; amount: string }
  | { kind: 'buyFromSupplier'; item: number; warehouse: number; quantity: number }
  | { kind: 'receiveGoods'; purchase: number }
  | { kind: 'moveStock'; item: number; from: number; quantity: number }
  /** Someone counts the shelf and types in the number, which breaks what a counter rule assumes. */
  | { kind: 'countStock'; item: number; warehouse: number; total: number };

export type History = Script<Operation>;

const item = fc.integer({ min: 1, max: 4 });
const customer = fc.integer({ min: 1, max: 3 });
const region = fc.integer({ min: 1, max: 2 });
const warehouse = fc.integer({ min: 1, max: 2 });
const person = fc.integer({ min: 1, max: 3 });
const quantity = fc.integer({ min: 1, max: 12 });
const money = fc.constantFrom('5.00', '10.00', '20.00', '40.00', '9.99');
const factor = fc.constantFrom('0.5', '2', '1.1', '0.9');
/** Any that was asked for so far. The world works out which one. */
const earlier = fc.nat({ max: 11 });
const city = fc.constantFrom('Pune', 'Kochi', 'Delhi');

function some<K extends Operation['kind'], T>(
  weight: number,
  kind: K,
  fields: { [P in keyof T]: fc.Arbitrary<T[P]> },
): { weight: number; arbitrary: fc.Arbitrary<{ kind: K } & T> } {
  const arbitrary = fc
    .record<T>(fields, { noNullPrototype: true })
    .map((values) => ({ kind, ...values }));
  return { weight, arbitrary };
}

const operation: fc.Arbitrary<Operation> = fc.oneof(
  some(4, 'setPrice', { item, price: money }),
  some(3, 'bulkSetPrice', { category: fc.constantFrom(2, 3), factor }),
  some(2, 'setCost', { item, cost: money }),
  some(1, 'setListPrice', { item: fc.constantFrom(1, 2), price: money }),
  some(1, 'retireItem', { item }),
  some(1, 'renameItem', { item, name: fc.constantFrom('Bolt', 'Nut') }),
  some(1, 'setTaxRate', { region, rate: fc.constantFrom('0.2', '0.1', '0.05') }),
  some(1, 'setPaymentDays', { customer, days: fc.constantFrom(14, 30, 60) }),
  some(1, 'setCreditLimit', { customer, limit: fc.constantFrom('100', '1000', '5000') }),
  some(1, 'blockCustomer', { customer, blocked: fc.boolean() }),
  some(1, 'moveCustomer', { customer, region, city }),
  some(1, 'addCustomer', { email: fc.constantFrom('dara@example.test', 'eli@example.test') }),
  some(1, 'deleteCustomer', { customer }),
  some(1, 'reassignCustomers', { from: person, to: person }),
  some(1, 'staffLeaves', { person }),
  some(9, 'placeOrder', {
    customer,
    warehouse,
    items: fc.uniqueArray(item, { minLength: 1, maxLength: 2 }),
    quantity,
  }),
  some(1, 'cancelOrder', { order: earlier }),
  some(4, 'shipOrder', { order: earlier }),
  some(4, 'invoiceOrder', { order: earlier }),
  some(3, 'payInvoice', { order: earlier, amount: money }),
  some(3, 'buyFromSupplier', { item, warehouse, quantity }),
  some(3, 'receiveGoods', { purchase: earlier }),
  some(2, 'moveStock', { item, from: warehouse, quantity }),
  some(1, 'countStock', { item, warehouse, total: fc.integer({ min: 20, max: 60 }) }),
);

export const history: fc.Arbitrary<History> = fc
  .tuple(
    fc.array(operation, { maxLength: 5, size: 'max' }),
    operation,
    fc.array(operation, { minLength: 1, maxLength: 14, size: 'max' }),
  )
  .map(([before, mistake, after]) => ({
    operations: [...before, mistake, ...after],
    mistake: before.length,
  }));
