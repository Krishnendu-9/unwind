import { addAccount, sealLog, verifyLog } from '@unwind/core';
import { createServer } from '@unwind/server';
import { GenericContainer } from 'testcontainers';
import { expect } from 'vitest';
import { act, placeOrder } from '../support/actions.js';
import { createDemoShop } from '../support/demo.js';

/** What the tools call the computer that runs the tests. */
const HOST = 'host.docker.internal';

/** What a tool needs inside its container. */
interface Needs {
  env?: Record<string, string>;
  files?: { target: string; content: string }[];
}

export interface Target {
  address: string;
  token: string;
  /** Requests that the server answered so far, by status. */
  answered: Map<number, number>;
  /** Runs a tool against the server and returns what it printed. Fails if the tool found something. */
  attackWith: (image: string, command: string[], more?: Needs) => Promise<string>;
  stop: () => Promise<void>;
}

/** A server with a past, an account that may do everything, and no limit that slows the tools down. */
export async function startTarget(): Promise<Target> {
  const shop = await createDemoShop();
  const { pool } = shop;
  const token = await addAccount(pool, { name: 'Ada', role: 'admin' });
  await pool.query(`
    insert into products (name, category, price, stock)
      select 'Shoe ' || n, 'shoes', 10, 100 from generate_series(1, 20) n;
    insert into customers (email) values ('asha@example.test')`);
  await act(pool, 'rahul', 'Wrong price', 'update products set price = 99');
  for (let n = 1; n < 20; n++) {
    await act(pool, 'shop', `Order ${n}`, placeOrder(1, n));
  }
  await sealLog(pool);
  const faults: string[] = [];
  const answered = new Map<number, number>();
  const server = await createServer(pool, {
    webRoot: 'packages/web/dist',
    maxRequests: { account: 1e9, address: 1e9 },
    onError: ({ stack = '' }) => faults.push(stack),
    onRequest: ({ status }) => answered.set(status, (answered.get(status) ?? 0) + 1),
  });
  const port = Number(new URL(await server.listen({ port: 0, host: '0.0.0.0' })).port);
  return {
    address: `http://${HOST}:${port}`,
    token,
    answered,
    attackWith: async (image, command, { env = {}, files = [] } = {}) => {
      const container = await new GenericContainer(image)
        .withEnvironment(env)
        .withCopyContentToContainer(files)
        .withExtraHosts([{ host: HOST, ipAddress: 'host-gateway' }])
        .withEntrypoint(['sleep'])
        .withCommand(['infinity'])
        .start();
      try {
        const { exitCode, output } = await container.exec(command);
        expect(exitCode, output).toBe(0);
        // The tools only see answers. These are what the server and the log say about themselves.
        expect(faults).toEqual([]);
        expect((await verifyLog(pool)).problems).toEqual([]);
        return output;
      } finally {
        await container.stop();
      }
    },
    stop: async () => {
      await server.close();
      await shop.drop();
    },
  };
}
