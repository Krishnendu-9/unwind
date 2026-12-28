import fc from 'fast-check';

/**
 * What a person wants to do. Every operation reads the live data when it runs, so the same
 * operation can have a different result in a world where the mistake never happened.
 */
export type Operation =
  | { kind: 'setPrice'; product: number; price: string }
  | { kind: 'saveSamePrice'; product: number }
  | { kind: 'bulkSetPrice'; category: string; factor: string }
  | { kind: 'editDescription'; product: number; text: string }
  | { kind: 'sell'; product: number; quantity: number }
  | { kind: 'restock'; product: number; quantity: number }
  | { kind: 'placeOrder'; email: string; product: number; quantity: number }
  | { kind: 'discountOrders'; email: string; factor: string }
  | { kind: 'createCustomer'; email: string }
  | { kind: 'deleteCustomer'; email: string }
  /** Types in a counted total. Never generated: it breaks what the counter rule assumes. */
  | { kind: 'countStock'; product: number; total: number };

export interface Product {
  category: string;
  price: string;
  stock: number;
}

export interface History {
  /** Products 1, 2 and 3. */
  products: Product[];
  operations: Operation[];
  /** Which operation is the mistake. */
  mistake: number;
}

/** The first two exist from the start, and each has one order. */
export const EMAILS = ['asha', 'ben', 'chen', 'dara'].map((name) => `${name}@example.test`);

const product = fc.integer({ min: 1, max: 3 });
const quantity = fc.integer({ min: 1, max: 12 });
const email = fc.constantFrom(...EMAILS);
// Few values, chosen so that a later change can end up at the old value again.
const price = fc.constantFrom('5.00', '10.00', '20.00', '40.00', '9.99', '0.01');
const factor = fc.constantFrom('0.5', '2', '1.1', '0.9', '3');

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
  some(3, 'setPrice', { product, price }),
  some(2, 'saveSamePrice', { product }),
  some(4, 'bulkSetPrice', { category: fc.constantFrom('shoes', 'hats'), factor }),
  some(1, 'editDescription', { product, text: fc.constantFrom('', 'Warm', 'Light') }),
  some(3, 'sell', { product, quantity }),
  some(2, 'restock', { product, quantity }),
  some(5, 'placeOrder', { email, product, quantity }),
  some(2, 'discountOrders', { email, factor }),
  some(3, 'createCustomer', { email }),
  some(2, 'deleteCustomer', { email }),
);

const start = fc.tuple(price, fc.integer({ min: 0, max: 25 }));

/** Built from separate parts, so that fast-check can shorten each part of a failing history. */
export const history: fc.Arbitrary<History> = fc
  .tuple(
    fc.tuple(start, start, start),
    fc.array(operation, { maxLength: 4, size: 'max' }),
    // Saving the same price again changes nothing, so it can't be a mistake.
    operation.filter(({ kind }) => kind !== 'saveSamePrice'),
    fc.array(operation, { minLength: 1, maxLength: 11, size: 'max' }),
  )
  .map(([products, before, mistake, after]) => ({
    products: products.map(([price, stock], i) => ({
      category: i < 2 ? 'shoes' : 'hats',
      price,
      stock,
    })),
    operations: [...before, mistake, ...after],
    mistake: before.length,
  }));
