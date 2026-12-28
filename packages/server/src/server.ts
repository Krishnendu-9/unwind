import { createHash, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import { fastify, type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { answerError } from './errors.js';
import { addRoutes } from './routes.js';

export const MIN_TOKEN_LENGTH = 16;

/** An approval names every row that was asked about, so it can be large. */
const MAX_BODY = 32 * 1024 * 1024;

export interface ServerOptions {
  /** Whoever has it can undo anything. */
  token: string;
  /** The folder with the built page. */
  webRoot: string;
  /** Hears about errors that aren't explained to the caller. */
  onError?: (error: Error) => void;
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
  { token, webRoot, onError = () => undefined }: ServerOptions,
): Promise<FastifyInstance> {
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`The access token needs at least ${MIN_TOKEN_LENGTH} characters`);
  }
  const app = fastify({
    bodyLimit: MAX_BODY,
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

  await app.register(
    (api, _options, done) => {
      // Runs before the body is read, for unknown paths too.
      api.addHook('onRequest', async (request, reply) => {
        void reply.header('cache-control', 'no-store');
        if (!isToken(request.headers.authorization, token)) {
          return reply.code(401).send({ error: 'The access token is missing or wrong.' });
        }
        return undefined;
      });
      addRoutes(api, pool);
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

/** Compares hashes in constant time, so that the answer's speed says nothing about the token. */
function isToken(authorization: string | undefined, token: string): boolean {
  const hash = (text: string): Buffer => createHash('sha256').update(text).digest();
  return timingSafeEqual(hash(authorization ?? ''), hash(`Bearer ${token}`));
}
