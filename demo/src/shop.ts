import { recordRefusal, runAction, type NewRefusal } from '@unwind/core';
import type { Pool, PoolClient } from 'pg';

// What people can do in the shop. Each one is an ordinary transaction with a label, and that is
// all an app has to do for Unwind.

/** The shop says no. `because` names the row that was the reason, if there is one. */
export class ShopError extends Error {
  readonly because: Pick<NewRefusal, 'table' | 'pk'> | undefined;

  constructor(message: string, because?: Pick<NewRefusal, 'table' | 'pk'>) {
    super(message);
    this.because = because;
  }
}

/** Changes the price of a whole category. This is where the mistake happens. */
export async function changePrices(
  pool: Pool,
  { category, factor }: { category: string; factor: string },
): Promise<string> {
  const label = `Change the price of all ${category} (×${factor})`;
  await runAction(pool, { label, actor: 'the manager' }, async (tx) => {
    const { rowCount } = await tx.query(
      'update products set price = round(price * $1::numeric, 2) where category = $2',
      [factor, category],
    );
    if (rowCount === 0) {
      throw new ShopError(`There are no ${category}`);
    }
  });
  return label;
}

export async function setPrice(
  pool: Pool,
  { product, price }: { product: number; price: string },
): Promise<string> {
  const label = `Set the price of ${await nameOf(pool, product)}`;
  await runAction(pool, { label, actor: 'an assistant' }, (tx) =>
    tx.query('update products set price = $1::numeric where id = $2', [price, product]),
  );
  return label;
}

export async function removeStock(
  pool: Pool,
  { product, quantity }: { product: number; quantity: number },
): Promise<string> {
  const label = `Take ${quantity} × ${await nameOf(pool, product)} out of stock`;
  await runAction(pool, { label, actor: 'the manager' }, (tx) => takeStock(tx, product, quantity));
  return label;
}

export async function deleteCustomer(
  pool: Pool,
  { customer }: { customer: number },
): Promise<string> {
  const label = 'Delete a customer';
  await runAction(pool, { label, actor: 'the manager' }, async (tx) => {
    const { rowCount } = await tx.query('delete from customers where id = $1', [customer]);
    if (rowCount === 0) {
      throw new ShopError('There is no such customer');
    }
  });
  return `${label}, and their orders`;
}

/** Copies the price into the order, as shops do. So a wrong price spreads. */
export async function placeOrder(
  pool: Pool,
  { customer, product, quantity }: { customer: number; product: number; quantity: number },
): Promise<string> {
  const label = `Order ${quantity} × ${await nameOf(pool, product)}`;
  // Not the customer's own name. The log keeps it, and `unwind forget` can't erase it from there.
  const actor = 'a customer';
  try {
    await runAction(pool, { label, actor }, async (tx) => {
      const { rowCount } = await tx.query('select from customers where id = $1 for key share', [
        customer,
      ]);
      if (rowCount === 0) {
        throw new ShopError('there is no such customer', {
          table: 'customers',
          pk: { id: customer },
        });
      }
      const price = await takeStock(tx, product, quantity);
      await tx.query(
        `insert into orders (customer_id, product_id, quantity, unit_price)
         values ($1, $2, $3, $4::numeric)`,
        [customer, product, quantity, price],
      );
    });
  } catch (error) {
    // By now the transaction is over. Otherwise the report would be rolled back with it.
    if (error instanceof ShopError && error.because) {
      await recordRefusal(pool, { ...error.because, label, actor, reason: error.message });
      throw new ShopError(`${label} was refused: ${error.message}`);
    }
    throw error;
  }
  return label;
}

/** Returns the price of what was taken. */
async function takeStock(tx: PoolClient, product: number, quantity: number): Promise<string> {
  const { rows } = await tx.query<{ price: string }>(
    `update products set stock = stock - $1::int where id = $2 and stock >= $1::int
     returning price::text`,
    [quantity, product],
  );
  const [taken] = rows;
  if (!taken) {
    throw new ShopError('not enough stock', { table: 'products', pk: { id: product } });
  }
  return taken.price;
}

async function nameOf(pool: Pool, product: number): Promise<string> {
  const { rows } = await pool.query<{ name: string }>('select name from products where id = $1', [
    product,
  ]);
  const [found] = rows;
  if (!found) {
    throw new ShopError('There is no such product');
  }
  return found.name;
}

/** One mistake, and a day of work after it. */
export async function playStory(pool: Pool): Promise<string> {
  await changePrices(pool, { category: 'games', factor: '10' });
  await placeOrder(pool, { customer: 3, product: 1, quantity: 1 });
  await placeOrder(pool, { customer: 4, product: 10, quantity: 1 });
  await setPrice(pool, { product: 2, price: '12' });
  await placeOrder(pool, { customer: 2, product: 4, quantity: 1 });
  await setPrice(pool, { product: 7, price: '490' });
  await placeOrder(pool, { customer: 1, product: 1, quantity: 1 });
  return 'The manager made every game ten times as expensive. After that, an assistant changed two prices, and four orders came in';
}

export interface Stock {
  products: { id: number; name: string; category: string; price: string; stock: number }[];
  customers: { id: number; email: string }[];
  /** Newest first. */
  orders: { id: number; email: string; name: string; quantity: number; price: string }[];
}

export async function readShop(pool: Pool): Promise<Stock & { database: string }> {
  const [products, customers, orders, databases] = await Promise.all([
    pool.query<Stock['products'][number]>(
      'select id, name, category, price::text, stock from products order by id',
    ),
    pool.query<Stock['customers'][number]>('select id, email from customers order by id'),
    pool.query<Stock['orders'][number]>(
      `select o.id, c.email, p.name, o.quantity, o.unit_price::text as price
       from orders o join customers c on c.id = o.customer_id join products p on p.id = o.product_id
       order by o.id desc limit 20`,
    ),
    // Another number means that the shop was replaced by a new one, even if it has the same name.
    pool.query<{ oid: string }>(
      'select oid::text from pg_database where datname = current_database()',
    ),
  ]);
  return {
    products: products.rows,
    customers: customers.rows,
    orders: orders.rows,
    database: databases.rows[0]?.oid ?? '',
  };
}
