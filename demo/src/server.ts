import { readFileSync } from 'node:fs';
import { Limiter, networkOf } from '@unwind/server';
import { fastify, type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { shopPage, type Notice } from './page.js';
import {
  changePrices,
  deleteCustomer,
  placeOrder,
  playStory,
  readShop,
  removeStock,
  setPrice,
  ShopError,
} from './shop.js';

export interface ShopOptions {
  /** Where the page sends people to undo something, and the token they need there. */
  unwindUrl: string;
  token: string;
  /** For a shop on the internet, which is made new every hour. */
  visitors?: VisitorLimits;
}

export interface VisitorLimits {
  /** The server in front, which says where a visitor comes from. */
  proxy: string;
  /** For one visitor. */
  changesPerMinute: number;
  /** For all of them together, until the next new shop. */
  changes: number;
}

type Fields = Readonly<Record<string, string>>;

/** What the steps of the story ask for. The third one asks for two orders. */
const STORY = ['/prices', '/price', '/orders', '/orders'];
const STEPS = [1, 2, 3, 3, 4];

/** The made-up shop. It is for people who try things out, so it has no sign-in. */
export function createShopServer(
  pool: Pool,
  { visitors, ...options }: ShopOptions,
): FastifyInstance {
  const app = fastify({ ...(visitors && { trustProxy: visitors.proxy }) });
  const limiter = new Limiter(visitors?.changesPerMinute ?? Infinity);
  /** Changes in this shop, and which shop that is. */
  let changes = 0;
  let current: string | undefined;
  const css = readFileSync(new URL('../shop.css', import.meta.url), 'utf8');
  const theme = readFileSync(new URL('../theme.js', import.meta.url), 'utf8');
  const icon = readFileSync(new URL('../icon.png', import.meta.url));
  /** What happened last. Shown once. */
  let notice: Notice | undefined;
  /** How much of the story was done, so that the page can point at the next step. */
  let done = 0;

  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_request, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    },
  );
  app.addHook('onRequest', async (request, reply) => {
    const from = request.headers['sec-fetch-site'];
    if (request.method !== 'GET' && from !== undefined && from !== 'same-origin') {
      return reply.code(403).send('This form was sent from another website.');
    }
    return undefined;
  });

  app.get('/', async (_request, reply) => {
    const shop = await readShop(pool);
    if (current !== undefined && shop.database !== current) {
      changes = 0;
      done = 0;
      notice = undefined;
    }
    current = shop.database;
    const page = shopPage({ ...shop, ...options, notice, now: STEPS[done] ?? 1 });
    notice = undefined;
    return reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(page);
  });
  app.get('/shop.css', (_request, reply) => reply.type('text/css; charset=utf-8').send(css));
  app.get('/theme.js', (_request, reply) =>
    reply.type('text/javascript; charset=utf-8').send(theme),
  );

  app.get('/icon.png', (_request, reply) => reply.type('image/png').send(icon));

  /** Does what a form asks, and shows the shop again with what came of it. */
  const onSubmit = (url: string, act: (fields: Fields) => Promise<string>): void => {
    app.post<{ Body: Fields | undefined }>(url, async ({ body, ip }, reply) => {
      try {
        if (limiter.secondsToWait(networkOf(ip)) > 0) {
          throw new ShopError('That was a lot at once. Wait a minute, and then go on.');
        }
        if (visitors && changes >= visitors.changes) {
          throw new ShopError(
            'This shop has seen enough for now. At the full hour, a new one opens.',
          );
        }
        limiter.count(networkOf(ip));
        changes += 1;
        notice = { text: await act(body ?? {}), problem: false };
        if (url === '/story') {
          done = STORY.length;
        } else if (url === STORY[done]) {
          done += 1;
        } else if (url === STORY[0]) {
          done = 1;
        }
      } catch (error) {
        if (!(error instanceof ShopError)) {
          throw error;
        }
        notice = { text: error.message, problem: true };
      }
      return reply.redirect('/', 303);
    });
  };
  onSubmit('/prices', ({ category = '', factor }) =>
    changePrices(pool, { category, factor: amount(factor, 'Times') }),
  );
  onSubmit('/price', ({ product, price }) =>
    setPrice(pool, { product: whole(product, 'Product'), price: amount(price, 'New price') }),
  );
  onSubmit('/stock', ({ product, quantity }) =>
    removeStock(pool, {
      product: whole(product, 'Product'),
      quantity: whole(quantity, 'How many'),
    }),
  );
  onSubmit('/orders', ({ customer, product, quantity }) =>
    placeOrder(pool, {
      customer: whole(customer, 'Customer'),
      product: whole(product, 'Product'),
      quantity: whole(quantity, 'How many'),
    }),
  );
  onSubmit('/customers/delete', ({ customer }) =>
    deleteCustomer(pool, { customer: whole(customer, 'Customer') }),
  );
  onSubmit('/story', () => playStory(pool));
  return app;
}

function whole(text: string | undefined, name: string): number {
  if (!/^[1-9]\d{0,5}$/.test(text ?? '')) {
    throw new ShopError(`${name} must be a whole number above 0`);
  }
  return Number(text);
}

function amount(text: string | undefined, name: string): string {
  if (text === undefined || !/^\d{1,5}(\.\d{1,2})?$/.test(text) || Number(text) === 0) {
    throw new ShopError(`${name} must be a number above 0, such as 1.5`);
  }
  return text;
}
