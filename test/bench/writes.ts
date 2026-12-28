import type pg from 'pg';
import { median, percentile } from './numbers.js';
import type { Server } from './server.js';

export const PRODUCTS = 10_000;
export const CUSTOMERS = 1_000;

const ROUNDS = 5;
const SECONDS = 3;

/** What pgbench runs, one transaction at a time. */
const WORK = {
  sell: `\\set product random(1, ${PRODUCTS})
update products set stock = stock - 1 where id = :product;
`,
  order: `\\set product random(1, ${PRODUCTS})
\\set customer random(1, ${CUSTOMERS})
begin;
insert into orders (customer_id, product_id, unit_price)
  select :customer, id, price from products where id = :product;
update products set stock = stock - 1 where id = :product;
commit;
`,
} as const;

export interface Speed {
  /** Transactions per second: the middle one of all rounds. */
  perSecond: number;
  /** Lowest and highest round. */
  range: [number, number];
  /** Milliseconds, over all rounds together. */
  typical: number;
  slow: number;
}

export interface WriteResult {
  work: keyof typeof WORK;
  clients: number;
  off: Speed;
  on: Speed;
}

export async function fillShop(pool: pg.Pool): Promise<void> {
  await pool.query(
    `insert into products (name, category, price, stock)
     select 'Shoe ' || n, 'shoes', 10 + n % 90, 1000000 from generate_series(1, ${PRODUCTS}) n`,
  );
  await pool.query(
    `insert into customers (email) select n || '@example.test' from generate_series(1, ${CUSTOMERS}) n`,
  );
  await pool.query('vacuum analyze');
}

export async function prepareWork(server: Server): Promise<void> {
  for (const [name, script] of Object.entries(WORK)) {
    await server.shell(`cat > /tmp/${name}.sql <<'END'\n${script}END`);
  }
}

interface Run {
  perSecond: number;
  times: number[];
}

async function pgbench(
  server: Server,
  database: string,
  work: keyof typeof WORK,
  clients: number,
): Promise<Run> {
  const output = await server.shell(
    `cd /tmp && rm -f times.* && pgbench -n -M prepared -f ${work}.sql -c ${clients} \
     -j ${Math.min(clients, 2)} -T ${SECONDS} -l --log-prefix=times -U test ${database} 2>&1 \
     && cat times.* | cut -d ' ' -f 3 > all && echo TIMES && cat all`,
  );
  const [summary = '', times = ''] = output.split('TIMES\n');
  if (!summary.includes('number of failed transactions: 0 ')) {
    throw new Error(`Some transactions failed:\n${summary}`);
  }
  return {
    perSecond: Number(/tps = ([\d.]+)/.exec(summary)?.[1]),
    times: times
      .trim()
      .split('\n')
      .map((microseconds) => Number(microseconds) / 1_000),
  };
}

function summarise(runs: readonly Run[]): Speed {
  const rates = runs.map(({ perSecond }) => perSecond);
  const times = runs.flatMap((run) => run.times);
  return {
    perSecond: median(rates),
    range: [Math.min(...rates), Math.max(...rates)],
    typical: percentile(times, 50),
    slow: percentile(times, 99),
  };
}

/** Small transactions, with tracking off and on. They take turns, so noise affects both equally. */
export async function measureWrites(server: Server): Promise<WriteResult[]> {
  const results: WriteResult[] = [];
  for (const work of ['sell', 'order'] as const) {
    for (const clients of [1, 8]) {
      const runs = { off: [] as Run[], on: [] as Run[] };
      for (let round = 0; round < ROUNDS; round++) {
        for (const mode of round % 2 === 0 ? (['off', 'on'] as const) : (['on', 'off'] as const)) {
          runs[mode].push(await pgbench(server, mode, work, clients));
        }
      }
      results.push({ work, clients, off: summarise(runs.off), on: summarise(runs.on) });
    }
  }
  return results;
}

/** One statement that changes every product, in milliseconds. */
export async function measureBulk(off: pg.Pool, on: pg.Pool): Promise<{ off: number; on: number }> {
  const times = { off: [] as number[], on: [] as number[] };
  for (let round = 0; round < ROUNDS; round++) {
    for (const [mode, pool] of Object.entries({ off, on }) as ['off' | 'on', pg.Pool][]) {
      const start = performance.now();
      await pool.query('update products set price = price + 1');
      times[mode].push(performance.now() - start);
    }
  }
  return { off: median(times.off), on: median(times.on) };
}

export interface LogSize {
  /** Bytes for each changed row, with indexes, if every change is its own transaction. */
  single: number;
  /** The same if one statement changes many rows. */
  bulk: number;
  /** Changed rows that each of the two was measured with. */
  rows: number;
}

/** How much the log grows. The size doesn't depend on waiting for the disk, so this doesn't wait. */
export async function measureLog(server: Server, on: pg.Pool): Promise<LogSize> {
  const rows = 10 * PRODUCTS;
  const grownBy = async (change: () => Promise<unknown>): Promise<number> => {
    const before = await readLog(on);
    await change();
    const after = await readLog(on);
    if (after.changes - before.changes !== rows) {
      throw new Error(`Expected ${rows} log entries, not ${after.changes - before.changes}`);
    }
    return (after.bytes - before.bytes) / rows;
  };
  const single = await grownBy(() =>
    server.shell(
      `PGOPTIONS='-c synchronous_commit=off' pgbench -n -M prepared -f /tmp/sell.sql -c 8 -j 2 \
       -t ${rows / 8} -U test on 2>&1`,
    ),
  );
  const bulk = await grownBy(async () => {
    for (let n = 0; n < rows / PRODUCTS; n++) {
      await on.query('update products set price = price + 1');
    }
  });
  return { single, bulk, rows };
}

async function readLog(pool: pg.Pool): Promise<{ changes: number; bytes: number }> {
  const { rows } = await pool.query<{ changes: string; bytes: string }>(
    `select (select count(*) from unwind.change) as changes,
            (select sum(pg_total_relation_size(oid)) from pg_class
             where relkind = 'r' and relnamespace = 'unwind'::regnamespace) as bytes`,
  );
  return { changes: Number(rows[0]?.changes), bytes: Number(rows[0]?.bytes) };
}
