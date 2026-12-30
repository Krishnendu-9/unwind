import type { PoolClient } from 'pg';
import { createDemoShop } from '../support/demo.js';
import { EMAILS, type History, type Operation } from './history.js';
import { Refused, Stage } from './stage.js';

/** The demo shop. */
export class World extends Stage<Operation, History> {
  readonly tables = [
    { name: 'products', key: ['id'], ignored: ['updated_at'] },
    { name: 'customers', key: ['id'] },
    { name: 'orders', key: ['id'] },
  ];
  /** The latest number of each customer. The shop knows it from their login, even once deleted. */
  #customers = new Map<string, number>();

  static async create(): Promise<World> {
    return new World(await createDemoShop());
  }

  protected async setUp({ products }: History): Promise<void> {
    this.#customers = new Map(EMAILS.slice(0, 2).map((email, i) => [email, i + 1]));
    await this.db.pool.query(
      `insert into products (id, name, category, price, stock, updated_at) overriding system value
       select n, 'Product ' || n, category, price, stock, '2026-01-01'
       from unnest($1::text[], $2::numeric[], $3::int[]) with ordinality p (category, price, stock, n)`,
      [
        products.map(({ category }) => category),
        products.map(({ price }) => price),
        products.map(({ stock }) => stock),
      ],
    );
    await this.db.pool.query(
      `insert into customers (id, email, welcome_sent_at) overriding system value
       select n, email, '2026-01-01' from unnest($1::text[]) with ordinality c (email, n)`,
      [EMAILS.slice(0, 2)],
    );
    await this.db.pool.query(
      `insert into orders (id, customer_id, product_id, unit_price) overriding system value
       select id, id, id, price from products where id <= 2`,
    );
  }

  protected override saved(operation: Operation, index: number): void {
    if (operation.kind === 'createCustomer') {
      this.#customers.set(operation.email, 100 + index);
    }
  }

  protected perform(tx: PoolClient, operation: Operation, index: number): Promise<void> {
    return perform(tx, operation, index, this.#customers);
  }
}

/**
 * New rows and times are numbered by the operation's place in the history. An identity column would
 * give the same customer a different id in each world.
 */
async function perform(
  tx: PoolClient,
  operation: Operation,
  index: number,
  customers: ReadonlyMap<string, number>,
): Promise<void> {
  const id = 100 + index;
  const now = new Date(Date.UTC(2026, 0, 2, 0, index)).toISOString();
  const run = async (sql: string, values: unknown[]): Promise<void> => {
    const { rowCount } = await tx.query(sql, values);
    if (rowCount === 0) {
      throw new Refused(because());
    }
  };
  let orderSaved = false;
  // An order is refused either because of its customer or, after it was saved, for lack of stock.
  const because = (): Refused['because'] => {
    if ('product' in operation && (operation.kind !== 'placeOrder' || orderSaved)) {
      return { table: 'products', pk: { id: operation.product } };
    }
    const customer = 'email' in operation ? customers.get(operation.email) : undefined;
    return customer === undefined ? undefined : { table: 'customers', pk: { id: customer } };
  };
  const takeStock = (product: number, quantity: number): Promise<void> =>
    run(`update products set stock = stock - $2, updated_at = $3 where id = $1 and stock >= $2`, [
      product,
      quantity,
      now,
    ]);

  switch (operation.kind) {
    case 'setPrice':
      return run('update products set price = $2, updated_at = $3 where id = $1', [
        operation.product,
        operation.price,
        now,
      ]);
    case 'saveSamePrice':
      return run('update products set price = price, updated_at = $2 where id = $1', [
        operation.product,
        now,
      ]);
    case 'bulkSetPrice':
      return run(
        'update products set price = price * $2::numeric, updated_at = $3 where category = $1',
        [operation.category, operation.factor, now],
      );
    case 'editDescription':
      return run('update products set description = $2, updated_at = $3 where id = $1', [
        operation.product,
        operation.text,
        now,
      ]);
    case 'sell':
      return takeStock(operation.product, operation.quantity);
    case 'restock':
      return run('update products set stock = stock + $2, updated_at = $3 where id = $1', [
        operation.product,
        operation.quantity,
        now,
      ]);
    case 'placeOrder':
      await run(
        `insert into orders (id, customer_id, product_id, quantity, unit_price)
         overriding system value
         select $1, c.id, p.id, $4, p.price from customers c, products p
         where c.email = $2 and p.id = $3`,
        [id, operation.email, operation.product, operation.quantity],
      );
      orderSaved = true;
      return takeStock(operation.product, operation.quantity);
    case 'discountOrders':
      return run(
        `update orders o set unit_price = unit_price * $2::numeric
         from customers c where c.id = o.customer_id and c.email = $1`,
        [operation.email, operation.factor],
      );
    case 'createCustomer':
      return run(
        `insert into customers (id, email, welcome_sent_at) overriding system value
         values ($1, $2, $3) on conflict (email) do nothing`,
        [id, operation.email, now],
      );
    case 'deleteCustomer':
      return run('delete from customers where email = $1', [operation.email]);
    case 'countStock':
      return run('update products set stock = $2, updated_at = $3 where id = $1', [
        operation.product,
        operation.total,
        now,
      ]);
  }
}
