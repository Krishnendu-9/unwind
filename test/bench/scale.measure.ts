import { apply, listActionPage, listActions, plan, prune, sealLog, verifyLog } from '@unwind/core';
import type pg from 'pg';
import { afterAll, beforeAll, it } from 'vitest';
import { act } from '../support/actions.js';
import { createShopTables, trackShop } from '../support/demo.js';
import { fillLog } from '../support/fill-log.js';
import { writeResults } from '../support/results.js';
import { size, time } from './numbers.js';
import { describeMachine, startServer, type Server } from './server.js';
import { fillShop } from './writes.js';

/** Each action is an order of four products, so it has five entries. */
const ITEMS = 4;
const SIZES = { small: 20_000, large: 2_000_000 } as const;
const DAYS = 100;

let server: Server;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

/** What was measured, by its description. */
type Measured = Map<string, string>;

it('measures a small and a very large log, and writes it into docs/results.md', async () => {
  const small = await measure('small');
  const large = await measure('large');
  const entries = (actions: number): string => (actions * (ITEMS + 1)).toLocaleString('en-US');
  const rows = [...large].map(([what, now]) => `| ${what} | ${small.get(what) ?? ''} | ${now} |`);
  await writeResults(
    'scale',
    `Measured on ${await describeMachine(server)}.

| | ${entries(SIZES.small)} entries | ${entries(SIZES.large)} entries |
| --- | --- | --- |
${rows.join('\n')}`,
  );
});

async function measure(name: keyof typeof SIZES): Promise<Measured> {
  const pool = await server.database(name);
  await createShopTables(pool);
  await trackShop(pool);
  await fillShop(pool);
  // Only while it is filled, which takes half as long this way.
  await pool.query("alter system set max_wal_size = '20GB'");
  await pool.query('select pg_reload_conf()');
  await fillLog(pool, { actions: SIZES[name], items: ITEMS, days: DAYS });
  await pool.query('vacuum analyze');
  await pool.query('alter system reset max_wal_size');
  await pool.query('select pg_reload_conf()');
  await pool.query('checkpoint');
  process.stdout.write(`${name}: filled, and now measured\n`);

  const measured: Measured = new Map();
  const note = (what: string, result: string): void => {
    measured.set(what, result);
    // This takes long, so it is good to see how far it is.
    process.stdout.write(`${name}: ${what}: ${result}\n`);
  };
  const timed = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    const result = await work();
    note(what, time(performance.now() - start));
    return result;
  };

  const sizeNow = async (): Promise<number> => {
    const { rows } = await pool.query<{ bytes: string }>(
      `select sum(pg_total_relation_size(oid)) as bytes from pg_class
       where relkind = 'r' and relnamespace = 'unwind'::regnamespace`,
    );
    return Number(rows[0]?.bytes);
  };
  note('Size of the log, with its indexes', size(await sizeNow()));
  await timed('List the newest 50 actions', () => listActions(pool, { limit: 50 }));
  await timed("List one person's newest 50", () =>
    listActions(pool, { limit: 50, actor: 'customer 77' }),
  );
  await timed('The first page of an account that may see none of them', () =>
    listActionPage(pool, { limit: 50 }, { tables: ['public.customers'] }),
  );
  await timed('Preview an action from the middle', () => plan(pool, SIZES[name] / 2));
  const { mistake, approved } = await makeMistake(pool, (work) =>
    timed('Preview a wrong price for 100 products, with 100 orders', work),
  );
  await timed('Undo it', async () => {
    const { status } = await apply(pool, mistake, approved);
    if (status !== 'applied') {
      throw new Error(`The undo ended as ${status}`);
    }
  });

  await timed('Seal the whole log for the first time', () => sealLog(pool));
  await makeMistake(pool, (work) => work());
  await timed('Seal what is new', () => sealLog(pool));
  const { problems } = await timed('Check all seals', () => verifyLog(pool));
  if (problems.length > 0) {
    throw new Error(`The log was changed: ${problems.slice(0, 3).join(' ')}`);
  }

  let last = performance.now();
  const steps: number[] = [];
  await timed(`Delete the oldest tenth`, () =>
    prune(pool, `${DAYS * 0.9} days`, {
      onStep: () => {
        steps.push(performance.now() - last);
        last = performance.now();
      },
    }),
  );
  note('The longest transaction of that', time(Math.max(...steps)));
  return measured;
}

async function makeMistake(
  pool: pg.Pool,
  preview: (work: () => ReturnType<typeof plan>) => ReturnType<typeof plan>,
): Promise<{ mistake: number; approved: Awaited<ReturnType<typeof plan>> }> {
  const mistake = await act(
    pool,
    'rahul',
    'Wrong price',
    'update products set price = price + 1 where id <= 100',
  );
  await act(
    pool,
    'shop',
    'Orders',
    `insert into orders (customer_id, product_id, unit_price)
     select 1, id, price from products where id <= 100`,
  );
  return { mistake, approved: await preview(() => plan(pool, mistake)) };
}
