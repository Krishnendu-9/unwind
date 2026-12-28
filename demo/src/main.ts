import pg from 'pg';
import { createShopServer } from './server.js';
import { setUp } from './setup.js';

/** Started by compose.yaml: `setup` once as an administrator, then `shop` as the shop's own user. */
async function main(command: string | undefined): Promise<void> {
  const { DATABASE_URL, UNWIND_URL, UNWIND_ADMIN_TOKEN, HOST = '127.0.0.1' } = process.env;
  if (!DATABASE_URL) {
    throw new Error('Set DATABASE_URL');
  }
  const pool = new pg.Pool({ connectionString: DATABASE_URL });
  pool.on('error', () => undefined);
  if (command === 'setup') {
    await setUp(pool);
    await pool.end();
    return;
  }
  if (command !== 'shop' || !UNWIND_URL || !UNWIND_ADMIN_TOKEN) {
    throw new Error('Say setup or shop. The shop also needs UNWIND_URL and UNWIND_ADMIN_TOKEN.');
  }
  const server = createShopServer(pool, { unwindUrl: UNWIND_URL, token: UNWIND_ADMIN_TOKEN });
  await server.listen({ host: HOST, port: 4681 });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void server.close().then(() => pool.end());
    });
  }
}

await main(process.argv[2]);
