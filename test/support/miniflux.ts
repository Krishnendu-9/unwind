import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';

/**
 * Miniflux 2.3.7, a feed reader that many people host for themselves (Apache 2.0). It is used as it
 * is: this is its official image, and it knows nothing about Unwind.
 */
const IMAGE =
  'miniflux/miniflux@sha256:7dee4a95e5b8a954f95568d5ac9dac4571e7ff41a4432cbe9d59d5f8e4b0a58a';
/** What the app calls the computer that runs the tests. */
const HOST = 'host.docker.internal';
const ADMIN = { name: 'admin', password: 'made-up-password' };

export interface Article {
  id: number;
  title: string;
  status: 'read' | 'unread';
  starred: boolean;
}

/** Made-up articles for the app to read. */
export class Publisher {
  readonly #feeds = new Map<string, string[]>();
  readonly #server: Server;

  constructor() {
    this.#server = createServer((request, response) => {
      const titles = this.#feeds.get((request.url ?? '').slice(1)) ?? [];
      response.setHeader('content-type', 'application/rss+xml');
      response.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>${request.url ?? ''}</title>
        <link>http://example.test/</link><description>Made up</description>
        ${titles
          .map(
            (title) => `<item><title>${title}</title><guid>${title}</guid>
              <link>http://example.test/${encodeURIComponent(title)}</link>
              <description>Text of ${title}</description>
              <enclosure url="http://example.test/${encodeURIComponent(title)}.mp3" length="1" type="audio/mpeg" />
            </item>`,
          )
          .join('')}</channel></rss>`);
    });
  }

  /** Returns the port that it listens on. */
  async start(): Promise<number> {
    await new Promise<void>((resolve) => this.#server.listen(0, resolve));
    return (this.#server.address() as AddressInfo).port;
  }

  publish(feed: string, ...titles: string[]): void {
    this.#feeds.set(feed, [...(this.#feeds.get(feed) ?? []), ...titles]);
  }

  async stop(): Promise<void> {
    await new Promise((resolve) => this.#server.close(resolve));
  }
}

export class Miniflux {
  readonly #container: StartedTestContainer;
  readonly #feedPort: number;

  private constructor(container: StartedTestContainer, feedPort: number) {
    this.#container = container;
    this.#feedPort = feedPort;
  }

  /** Starts it on an empty database, in which it creates its own tables. */
  static async start(databaseUrl: string, feedPort: number): Promise<Miniflux> {
    const url = new URL(databaseUrl);
    url.hostname = HOST;
    url.searchParams.set('sslmode', 'disable');
    const container = await new GenericContainer(IMAGE)
      .withEnvironment({
        DATABASE_URL: url.href,
        RUN_MIGRATIONS: '1',
        CREATE_ADMIN: '1',
        ADMIN_USERNAME: ADMIN.name,
        ADMIN_PASSWORD: ADMIN.password,
        // It should only do what the test asks for.
        DISABLE_SCHEDULER_SERVICE: '1',
        // The made-up articles come from this computer.
        FETCHER_ALLOW_PRIVATE_NETWORKS: '1',
      })
      .withExtraHosts([{ host: HOST, ipAddress: 'host-gateway' }])
      .withExposedPorts(8080)
      .withWaitStrategy(Wait.forHttp('/healthcheck', 8080))
      .start();
    return new Miniflux(container, feedPort);
  }

  /** Does what its apps do, through its public API. */
  async call<T = null>(method: string, path: string, body?: object): Promise<T> {
    const { name, password } = ADMIN;
    const reply = await fetch(
      `http://${this.#container.getHost()}:${this.#container.getMappedPort(8080)}/v1/${path}`,
      {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`${name}:${password}`).toString('base64')}`,
          'content-type': 'application/json',
        },
        ...(body && { body: JSON.stringify(body) }),
      },
    );
    const text = await reply.text();
    if (!reply.ok) {
      throw new Error(`${method} ${path}: ${reply.status} ${text}`);
    }
    return (text === '' ? null : JSON.parse(text)) as T;
  }

  async subscribe(feed: string, category: string): Promise<{ feed: number; category: number }> {
    const { id } = await this.call<{ id: number }>('POST', 'categories', { title: category });
    const { feed_id } = await this.call<{ feed_id: number }>('POST', 'feeds', {
      feed_url: `http://${HOST}:${this.#feedPort}/${feed}`,
      category_id: id,
    });
    return { feed: feed_id, category: id };
  }

  async articles(): Promise<Article[]> {
    const { entries } = await this.call<{ entries: Article[] }>(
      'GET',
      'entries?order=id&limit=100',
    );
    return entries.map(({ id, title, status, starred }) => ({ id, title, status, starred }));
  }

  async stop(): Promise<void> {
    await this.#container.stop();
  }
}
