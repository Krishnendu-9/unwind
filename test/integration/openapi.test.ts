import { createServer } from '@unwind/server';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { openApi } from '../../packages/server/src/openapi.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

// Whether the answers fit is checked wherever a server is made with createServer from support/contract.ts.

let shop: TestDatabase;
let server: Awaited<ReturnType<typeof createServer>>;

beforeAll(async () => {
  shop = await createDemoShop();
  server = await createServer(shop.pool, { webRoot: 'packages/web' });
});

afterAll(async () => {
  await server.close();
  await shop.drop();
});

it('is there for anyone to read', async () => {
  const reply = await server.inject('/openapi.json');
  expect(reply.json()).toEqual(openApi);
});

it('names every address of the API, and none that is not there', () => {
  const described = Object.entries(openApi.paths).flatMap(([path, methods]) =>
    Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`),
  );
  const routes = server
    .printRoutes({ commonPrefix: false })
    .split('\n')
    .flatMap((line) => {
      const [, path = '', methods = ''] = /(\/\S*) \(([A-Z, ]+)\)/.exec(line) ?? [];
      return methods.split(', ').map((method) => `${method} ${path.replaceAll(/:(\w+)/g, '{$1}')}`);
    });
  // printRoutes draws a tree, so a line only has the end of the address.
  const ends = routes.filter((route) => /^(GET|POST) \/./.test(route) && !route.includes('*'));
  for (const route of ends) {
    const [method = '', end = ''] = route.split(' ');
    const known = described.some((one) => one.startsWith(`${method} `) && one.endsWith(end));
    expect(known || ['/openapi.json', '/sign-in/options'].includes(end), route).toBe(true);
  }
  for (const one of described) {
    const [method = '', path = ''] = one.split(' ');
    const url = path.replaceAll(/\{(\w+)\}/g, ':$1');
    expect(server.hasRoute({ method, url }), one).toBe(true);
  }
});
