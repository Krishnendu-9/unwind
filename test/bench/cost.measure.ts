import { cpus } from 'node:os';
import type pg from 'pg';
import { afterAll, beforeAll, it } from 'vitest';
import { createShopTables, trackShop } from '../support/demo.js';
import { writeResults } from '../support/results.js';
import { report } from './report.js';
import { startServer, type Server } from './server.js';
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
  const machine = await describeMachine(off);
  await writeResults('cost', report({ machine, writes, bulk, log, undos, logEntries }));
});

async function count(pool: pg.Pool, sql: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(sql);
  return rows[0]?.n ?? 0;
}

async function describeMachine(pool: pg.Pool): Promise<string> {
  const { rows } = await pool.query<{ server_version: string }>('show server_version');
  const processors = (await server.shell('nproc')).trim();
  const version = rows[0]?.server_version.split(' ')[0] ?? '';
  return `PostgreSQL ${version} with its default settings, in Docker with ${processors} processors of a ${cpus()[0]?.model.trim() ?? 'computer'}, and Node ${process.versions.node}`;
}
