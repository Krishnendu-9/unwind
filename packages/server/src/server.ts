import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import { fastify, type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { answerError } from './errors.js';
import { createGuard } from './guard.js';
import { addRoutes } from './routes.js';

/** For each kind of row that is read. A preview of this many needs some 300 MB for a few seconds. */
const MAX_ROWS = 50_000;

/** How long a request may take to arrive. Without a limit, a few slow ones could stay forever. */
const REQUEST_TIMEOUT = 120_000;

/** Enough for everything but an approval. */
const MAX_BODY = 64 * 1024;

export interface ServerOptions {
  /** The folder with the built page. */
  webRoot: string;
  /** Hears about errors that aren't explained to the caller. */
  onError?: (error: Error) => void;
  /** Hears about wrong access tokens, and where they came from. */
  onWarning?: (text: string) => void;
  /**
   * The addresses of servers that pass requests on, separated by commas. Only these are believed
   * about who is asking. Without this, everyone behind such a server counts as one.
   */
  proxy?: string;
  /** Actions that involve more rows than this are left to the command line. */
  maxRows?: number;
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
    proxy,
    maxRows = MAX_ROWS,
  }: ServerOptions,
): Promise<FastifyInstance> {
  const app = fastify({
    bodyLimit: MAX_BODY,
    requestTimeout: REQUEST_TIMEOUT,
    ...(proxy !== undefined && { trustProxy: proxy }),
    // By default, Fastify changes values until they fit and drops fields that it doesn't know.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });
  app.addHook('onRequest', async (_request, reply) => {
    void reply.headers({
      'content-security-policy':
        "default-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
    return Promise.resolve();
  });
  app.setErrorHandler((error, _request, reply) => answerError(error, reply, onError));

  const letIn = createGuard(pool, onWarning);
  await app.register(
    (api, _options, done) => {
      // Runs before the body is read, for unknown paths too.
      api.addHook('onRequest', async (request, reply) => {
        void reply.header('cache-control', 'no-store');
        return letIn(request, reply);
      });
      addRoutes(api, pool, { maxRows });
      // Without this, the page's files would be searched, and nobody would be asked for the token.
      api.all('/*', (_request, reply) =>
        reply.code(404).send({ error: 'There is nothing at this address.' }),
      );
      done();
    },
    { prefix: '/api' },
  );
  await app.register(fastifyStatic, { root: resolve(webRoot) });
  return app;
}
