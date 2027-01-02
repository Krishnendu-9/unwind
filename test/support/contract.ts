import { createServer as create, type ServerOptions } from '@unwind/server';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import type pg from 'pg';
import { expect } from 'vitest';
import { openApi } from '../../packages/server/src/openapi.js';

type Ask = (options: InjectOptions | string) => Promise<LightMyRequestResponse>;
type Responses = Record<string, { content?: object }>;

const paths = openApi.paths as Record<string, Record<string, { responses: Responses }>>;
const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
ajv.addSchema(openApi, 'api');

/**
 * Creates a server like the real function. Every answer that a test gets from it has to be one that
 * the description of the API names, or else the test fails.
 */
export async function createServer(
  pool: pg.Pool,
  options: ServerOptions,
): ReturnType<typeof create> {
  const server = await create(pool, options);
  const ask = server.inject.bind(server) as Ask;
  const inject: Ask = async (options) => {
    const reply = await ask(options);
    const { url = '/', method = 'GET' } = typeof options === 'string' ? { url: options } : options;
    if (typeof url !== 'string') {
      throw new Error('Write the address as text');
    }
    const path = url.split('?')[0] ?? '';
    const known = Object.keys(paths).find((one) =>
      new RegExp(`^${one.replaceAll(/\{\w+\}/g, '[^/]+')}$`).test(path),
    );
    const verb = method.toLowerCase();
    const { responses } = paths[known ?? '']?.[verb] ?? {};
    if (known === undefined || !responses) {
      return reply;
    }
    const what = `${method} ${known} answered ${reply.statusCode}`;
    const response = responses[reply.statusCode];
    expect(response, `${what}, which its description doesn't have`).toBeDefined();
    const [type = ''] = Object.keys(response?.content ?? {});
    expect(String(reply.headers['content-type']), what).toContain(type);
    if (type === 'application/json') {
      const pointer = [
        'paths',
        known,
        verb,
        'responses',
        reply.statusCode,
        'content',
        type,
        'schema',
      ]
        .map((part) => encodeURIComponent(String(part).replaceAll('~', '~0').replaceAll('/', '~1')))
        .join('/');
      ajv.validate({ $ref: `api#/${pointer}` }, reply.json());
      expect(ajv.errors ?? [], `${what}: ${reply.body.slice(0, 500)}`).toEqual([]);
    }
    return reply;
  };
  return Object.assign(server, { inject });
}
