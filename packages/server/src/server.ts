import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fastify, type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { addSignIn, CompanyDoor, type CompanySignIn } from './company-sign-in.js';
import { answerError } from './errors.js';
import { createGuard, nameOf, type RequestLimits } from './guard.js';
import { addHealth } from './health.js';
import { Metrics } from './metrics.js';
import { openApi } from './openapi.js';
import { addPage } from './page.js';
import { BusyError, Queue } from './queue.js';
import { addRoutes } from './routes.js';

/** For each kind of row that is read. A preview of this many needs some 300 MB for a few seconds. */
const MAX_ROWS = 50_000;

/** How long a request may take to arrive. Without a limit, a few slow ones could stay forever. */
const REQUEST_TIMEOUT = 120_000;

/** Previews and undos at the same time. More wouldn't be faster, but would need more memory. */
const AT_ONCE = 2;
const MAX_WAITING = 20;
/** Of these, for one account. The page only ever asks for one at a time. */
const MAX_WAITING_EACH = 5;

/**
 * Lists of actions at the same time. One counts the rows of up to 200 actions, which can take long
 * too. Apart from the previews, so that people can still look around while those wait. Together they
 * leave half of the pool's ten connections to everything else.
 */
const LISTS_AT_ONCE = 3;

/** How long a preview or a list may take. One of 30,000 rows took 3 seconds. See docs/results.md. */
const PREVIEW_SECONDS = 30;

/** Enough for everything but an approval. */
const MAX_BODY = 64 * 1024;

/** One request, for the log. It has no token, and nothing that was sent or asked for. */
export interface RequestEntry {
  requestId: string;
  method: string;
  /** Such as `/api/actions/:id`, or null if there is nothing at the address. */
  route: string | null;
  status: number;
  ms: number;
  address: string;
  /** Who was signed in. */
  account: string | null;
}

export interface ServerOptions {
  /** The folder with the built page. */
  webRoot: string;
  /** Hears about errors that aren't explained to the caller. */
  onError?: (error: Error, requestId: string) => void;
  /** Hears about every request, once it was answered. */
  onRequest?: (entry: RequestEntry) => void;
  /** Hears about wrong access tokens, and where they came from. */
  onWarning?: (text: string) => void;
  /**
   * The addresses of servers that pass requests on, separated by commas. Only these are believed
   * about who is asking. Without this, everyone behind such a server counts as one.
   */
  proxy?: string;
  /** Actions that involve more rows than this are left to the command line. */
  maxRows?: number;
  /** A preview that takes longer than this is stopped, so that others get their turn. */
  previewSeconds?: number;
  /** An undo that writes to more rows than this has to be confirmed by a second person. */
  secondPersonOver?: number;
  /** How many requests are too many. */
  maxRequests?: RequestLimits;
  /** Lets people sign in with their company's account. Access tokens work too. */
  companySignIn?: CompanySignIn;
}

/** Finds the page that `npm run build` made. */
export function findWebPage(): string {
  try {
    return dirname(createRequire(import.meta.url).resolve('@unwind/web/index.html'));
  } catch {
    throw new Error("The web page isn't built yet. Run: npm run build");
  }
}

/** Creates the web server. Call `listen` on it to start, and `close` to stop. */
export async function createServer(
  pool: Pool,
  {
    webRoot,
    onError = () => undefined,
    onWarning = () => undefined,
    onRequest = () => undefined,
    proxy,
    maxRows = MAX_ROWS,
    previewSeconds = PREVIEW_SECONDS,
    secondPersonOver = Infinity,
    maxRequests = {},
    companySignIn,
  }: ServerOptions,
): Promise<FastifyInstance> {
  const app = fastify({
    bodyLimit: MAX_BODY,
    requestTimeout: REQUEST_TIMEOUT,
    // Never taken from the request, or else someone could fill the log with what they like.
    genReqId: () => randomUUID(),
    ...(proxy !== undefined && { trustProxy: proxy }),
    // By default, Fastify changes values until they fit and drops fields that it doesn't know.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });
  const queue = new Queue(AT_ONCE, MAX_WAITING, MAX_WAITING_EACH);
  const lists = new Queue(LISTS_AT_ONCE, MAX_WAITING, MAX_WAITING_EACH);
  const metrics = new Metrics(pool, { previews: queue, lists });
  app.addHook('onRequest', async (request, reply) => {
    void reply.headers({
      'x-request-id': request.id,
      'content-security-policy':
        "default-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'cross-origin-embedder-policy': 'require-corp',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-resource-policy': 'same-origin',
      'permissions-policy': 'camera=(), geolocation=(), microphone=(), payment=(), usb=()',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
    return Promise.resolve();
  });
  app.addHook('onResponse', async (request, { statusCode: status, elapsedTime }) => {
    const { id: requestId, method, ip: address, routeOptions } = request;
    const route = routeOptions.url ?? null;
    metrics.requests.add({ method, route: route ?? 'none', status }, elapsedTime / 1000);
    const ms = Math.round(elapsedTime);
    onRequest({ requestId, method, route, status, ms, address, account: nameOf(request) });
    return Promise.resolve();
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof BusyError) {
      metrics.refused.add({ reason: 'queue' });
    }
    return answerError(error, request, reply, onError);
  });

  app.addHook('onClose', () => {
    metrics.stop();
  });

  addHealth(app, pool, onError);
  // It is the same everywhere, so a token would protect nothing.
  app.get('/openapi.json', () => openApi);
  const door = companySignIn && new CompanyDoor(companySignIn);
  addSignIn(app, pool, door, { onError, onWarning, metrics });
  const letIn = createGuard(pool, onWarning, metrics, door, maxRequests);
  app.get('/metrics', { onRequest: letIn }, (_request, reply) =>
    reply.type(Metrics.contentType).send(metrics.read()),
  );
  await app.register(
    (api, _options, done) => {
      // Runs before the body is read, for unknown paths too.
      api.addHook('onRequest', async (request, reply) => {
        void reply.header('cache-control', 'no-store');
        return letIn(request, reply);
      });
      addRoutes(api, pool, { maxRows, previewSeconds, secondPersonOver, queue, lists, metrics });
      // Without this, the page's files would be searched, and nobody would be asked for the token.
      api.all('/*', (_request, reply) =>
        reply.code(404).send({ error: 'There is nothing at this address.' }),
      );
      done();
    },
    { prefix: '/api' },
  );
  addPage(app, resolve(webRoot));
  return app;
}
