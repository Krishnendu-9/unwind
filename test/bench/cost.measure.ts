import type pg from 'pg';
import { afterAll, beforeAll, it } from 'vitest';
import { createShopTables, trackShop } from '../support/demo.js';
import { writeResults } from '../support/results.js';
import { report } from './report.js';
import { describeMachine, startServer, type Server } from './server.js';
import { measureUndo, type UndoResult } from './undo.js';
import {
  fillShop,
  measureBulk,
  measureLog,
  measureWrites,
  prepareWork,
  PRODUCTS,
} from './writes.js';

let server: Server;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.stop();
});

it('measures what tracking and undoing cost, and writes it into docs/results.md', async () => {
  const off = await server.database('off');
  const on = await server.database('on');
  await Promise.all([off, on].map(createShopTables));
  await trackShop(on);
  await fillShop(off);
  await fillShop(on);
  await prepareWork(server);

  const bulk = { rows: PRODUCTS, ...(await measureBulk(off, on)) };
  const writes = await measureWrites(server);
  const log = await measureLog(server, on);
  const logEntries = await count(on, 'select count(*)::int as n from unwind.change');
  const undos: UndoResult[] = [];
  for (const products of [100, 1_000, PRODUCTS]) {
    undos.push(await measureUndo(on, products));
  }
  const machine = await describeMachine(server);
  await writeResults('cost', report({ machine, writes, bulk, log, undos, logEntries }));
});

async function count(pool: pg.Pool, sql: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(sql);
  return rows[0]?.n ?? 0;
}
