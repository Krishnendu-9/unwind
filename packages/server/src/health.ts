import { checkReady } from '@unwind/core';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';

/** How long an answer counts. Anyone may ask, so not every question may reach the database. */
const REMEMBER_MS = 2_000;

/** For whatever starts, restarts and watches the server. It has no account, so it learns little. */
export function addHealth(
  app: FastifyInstance,
  pool: Pool,
  onError: (error: Error, requestId: string) => void,
): void {
  let last: { until: number; ready: Promise<boolean> } | undefined;

  // The process works. If this fails, starting it again may help.
  app.get('/healthz', () => ({ status: 'ok' }));

  // Requests can be sent here. If this fails, starting again wouldn't help.
  app.get('/readyz', async (request, reply) => {
    if (!last || performance.now() > last.until) {
      const ready = checkReady(pool).then(
        () => true,
        (error: unknown) => {
          onError(error instanceof Error ? error : new Error(String(error)), request.id);
          return false;
        },
      );
      last = { until: Infinity, ready };
      const current = last;
      void ready.then(() => (current.until = performance.now() + REMEMBER_MS));
    }
    const ready = await last.ready;
    return reply.code(ready ? 200 : 503).send({ status: ready ? 'ready' : 'not ready' });
  });
}
