import { recordRefusal, runAction } from '@unwind/core';
import type { PoolClient } from 'pg';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';
import { EMAILS, type History, type Operation } from './history.js';
import { cell, type State } from './judge.js';

/** The shop said no: no such customer, not enough stock, or the email is taken. */
class Refused extends Error {
  /** The row that caused it. Undefined if the shop never knew such a customer. */
  readonly because: { table: 'customers' | 'products'; id: number } | undefined;

  constructor(because: Refused['because']) {
    super('Refused');
    this.because = because;
  }
}

export interface Played {
  /** Whether each operation succeeded. Undefined for the mistake in the world without it. */
  succeeded: (boolean | undefined)[];
  /** The mistake's action, or null if it was refused, left out, or changed nothing. */
  mistakeId: number | null;
}

/** One database with the demo shop in it, used for one history after another. */
export class World {
  readonly db: TestDatabase;
  /** The latest number of each customer. The shop knows it from their login, even once deleted. */
  #customers = new Map<string, number>();

  private constructor(db: TestDatabase) {
    this.db = db;
  }

  static async create(): Promise<World> {
    return new World(await createDemoShop());
  }

  /** Starts again from the history's first day, and plays it with or without the mistake. */
  async play(history: History, withMistake: boolean): Promise<Played> {
    await this.#reset(history);
    const played: Played = { succeeded: [], mistakeId: null };
    for (const [i, operation] of history.operations.entries()) {
      const isMistake = i === history.mistake;
      if (isMistake && !withMistake) {
        played.succeeded.push(undefined);
        continue;
      }
      const before = isMistake ? await this.state() : undefined;
      const actionId = await this.#run(operation, i);
      played.succeeded.push(actionId !== null);
      if (before && !sameState(before, await this.state())) {
        played.mistakeId = actionId;
      }
    }
    return played;
  }

  /** Every value, except those under an ignore rule, which Unwind promises nothing about. */
  async state(tx: Pick<PoolClient, 'query'> = this.db.pool): Promise<State> {
    const { rows } = await tx.query<{ table: string; id: number; column: string; value: string }>(
      `select t.name as "table", t.id, c.key as "column", c.value::text as value
       from (
         select 'products' as name, id, to_jsonb(p) - 'updated_at' as cells from products p
         union all select 'customers', id, to_jsonb(c) from customers c
         union all select 'orders', id, to_jsonb(o) from orders o
       ) t cross join jsonb_each(t.cells) c`,
    );
    return new Map(rows.map(({ table, id, column, value }) => [cell(table, id, column), value]));
  }

  async #reset({ products }: History): Promise<void> {
    await this.db.pool.query(`
      delete from orders; delete from customers; delete from products;
      delete from unwind.undo_run; delete from unwind.targeted_column; delete from unwind.change;
      delete from unwind.action; delete from unwind.refused_attempt`);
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

  /** Runs one operation as one action. Returns the action's id, or null if the shop refused. */
  async #run(operation: Operation, index: number): Promise<number | null> {
    try {
      const actionId = await runAction(
        this.db.pool,
        { label: `${index}: ${operation.kind}`, actor: `person ${index}` },
        async (tx) => {
          await perform(tx, operation, index, this.#customers);
          const { rows } = await tx.query<{ id: string }>(
            'select id from unwind.action where txid = pg_current_xact_id()',
          );
          return Number(rows[0]?.id);
        },
      );
      if (operation.kind === 'createCustomer') {
        this.#customers.set(operation.email, 100 + index);
      }
      return actionId;
    } catch (error) {
      if (error instanceof Refused) {
        if (error.because) {
          await recordRefusal(this.db.pool, {
            table: error.because.table,
            pk: { id: error.because.id },
            label: operation.kind,
          });
        }
        return null;
      }
      throw error;
    }
  }
}

function sameState(a: State, b: State): boolean {
  return a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);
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
      return { table: 'products', id: operation.product };
    }
    const customer = 'email' in operation ? customers.get(operation.email) : undefined;
    return customer === undefined ? undefined : { table: 'customers', id: customer };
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
