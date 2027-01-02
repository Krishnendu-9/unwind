import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fastify, type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage } from './page.js';

let folder: string;
let app: FastifyInstance;

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'unwind-page-'));
  const root = join(folder, 'dist');
  await mkdir(join(root, 'assets'), { recursive: true });
  await writeFile(join(folder, 'secret.txt'), 'secret');
  await writeFile(join(root, 'index.html'), '<div id="root"></div>');
  await writeFile(join(root, '.env'), 'secret');
  await writeFile(join(root, 'assets', 'index-1a.js'), 'start()');
  await writeFile(join(root, 'assets', 'two words.svg'), '<svg />');
  app = fastify();
  addPage(app, root);
});

afterAll(async () => {
  await app.close();
  await rm(folder, { recursive: true });
});

describe('the files of the page', () => {
  it('are sent with the right type', async () => {
    for (const [url, type, body] of [
      ['/', 'text/html', '<div id="root"></div>'],
      ['/index.html', 'text/html', '<div id="root"></div>'],
      ['/?from=mail', 'text/html', '<div id="root"></div>'],
      ['/assets/index-1a.js', 'javascript', 'start()'],
      ['/assets/two%20words.svg', 'image/svg+xml', '<svg />'],
    ] as const) {
      const reply = await app.inject({ url });
      expect(reply.statusCode, url).toBe(200);
      expect(reply.headers['content-type'], url).toContain(type);
      expect(reply.body, url).toBe(body);
    }
  });

  it('are not sent again if the browser has them', async () => {
    const first = await app.inject({ url: '/' });
    const headers = { 'if-none-match': first.headers.etag ?? '' };
    expect(headers['if-none-match']).not.toBe('');
    const again = await app.inject({ url: '/', headers });
    expect(again.statusCode).toBe(304);
    expect(again.body).toBe('');
  });

  it('can be asked about without being sent', async () => {
    const reply = await app.inject({ method: 'HEAD', url: '/' });
    expect(reply.statusCode).toBe(200);
    expect(reply.headers['content-length']).toBe('21');
    expect(reply.body).toBe('');
  });

  it('are all that is sent', async () => {
    for (const url of [
      '/nothing',
      '/assets',
      '/assets/',
      '/.env',
      '/%2eenv',
      '/../secret.txt',
      '/..%2fsecret.txt',
      '/assets/../../secret.txt',
      '/assets/..%2f..%2fsecret.txt',
      '/..\\secret.txt',
      '/%00',
      '/%ff',
    ]) {
      const reply = await app.inject({ url });
      expect(reply.statusCode, url).toBeGreaterThanOrEqual(400);
      expect(reply.statusCode, url).toBeLessThan(500);
      expect(reply.body, url).not.toBe('secret');
    }
    expect((await app.inject({ method: 'POST', url: '/' })).statusCode).toBe(404);
  });
});
