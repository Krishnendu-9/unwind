import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { hasDatabase, startOver } from './fresh.js';
import { createShopServer } from './server.js';
import { setUp } from './setup.js';

const HOUR = 3_600_000;

/**
 * Started by compose.yaml: `setup` once as an administrator, then `shop` as the shop's own user.
 * For the demo on the internet, `renew` keeps running instead of `setup`. See demo/live.
 */
async function main(command: string | undefined): Promise<void> {
  const { DATABASE_URL, UNWIND_URL, UNWIND_TOKEN, HOST = '127.0.0.1', PROXY } = process.env;
  if (!DATABASE_URL || !UNWIND_TOKEN) {
    throw new Error('Set DATABASE_URL and UNWIND_TOKEN');
  }
  const pool = new pg.Pool({ connectionString: DATABASE_URL });
  pool.on('error', () => undefined);
  if (command === 'setup') {
    await setUp(pool, UNWIND_TOKEN);
    await pool.end();
    return;
  }
  if (command === 'renew') {
    await renewEveryHour(pool, UNWIND_TOKEN);
    return;
  }
  if (command !== 'shop' || !UNWIND_URL) {
    throw new Error('Say setup, renew or shop. The shop also needs UNWIND_URL.');
  }
  const server = createShopServer(pool, {
    unwindUrl: UNWIND_URL,
    token: UNWIND_TOKEN,
    ...(PROXY && { visitors: { proxy: PROXY, changesPerMinute: 30, changes: 2_000 } }),
  });
  await server.listen({ host: HOST, port: 4681 });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void server.close().then(() => pool.end());
    });
  }
}

/** A new shop at every full hour, and whenever there is none, such as after the database started. */
async function renewEveryHour(admin: pg.Pool, token: string): Promise<void> {
  const names = { database: 'shop', template: 'shop_new', token };
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      stop.abort();
    });
  }
  let hour = -1;
  while (!stop.signal.aborted) {
    const now = Math.floor(Date.now() / HOUR);
    try {
      if (now !== hour || !(await hasDatabase(admin, names.database))) {
        await startOver(admin, names);
        hour = now;
        console.log(`${new Date().toISOString()} A new shop has opened`);
      }
    } catch (error) {
      // Tried again below. The database may be starting.
      console.error(`${new Date().toISOString()} ${String(error)}`);
    }
    await sleep(2_000, undefined, { signal: stop.signal }).catch(() => undefined);
  }
  await admin.end();
}

await main(process.argv[2]);
