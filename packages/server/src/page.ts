import { send } from '@fastify/send';
import type { FastifyInstance } from 'fastify';

/**
 * Serves the files of the page to anyone. `@fastify/static` does the same with this package, but it
 * also brings code for searching folders, which nobody needs here and which had known problems.
 */
export function addPage(app: FastifyInstance, root: string): void {
  app.get('/*', async ({ raw }, reply) => {
    const [path = '/'] = (raw.url ?? '/').split('?');
    const { type, statusCode, headers, stream } = await send(raw, path, { root });
    // Its answers for a folder and for what isn't there are pages of their own.
    if (type !== 'file') {
      reply.callNotFound();
      return reply;
    }
    return reply.code(statusCode).headers(headers).send(stream);
  });
}
