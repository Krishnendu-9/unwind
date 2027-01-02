import { addRule, apply, install, listActions, plan, track, type ApplyResult } from '@unwind/core';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { Miniflux, Publisher, type Article } from '../support/miniflux.js';

/**
 * Undoes mistakes in an app that somebody else wrote. Everything is done and checked through the
 * app's own API, and nothing in the app was changed for Unwind.
 */

let database: TestDatabase;
let pool: pg.Pool;
let publisher: Publisher;
let app: Miniflux;
let news: { feed: number; category: number };
let music: { feed: number; category: number };

beforeAll(async () => {
  database = await createTestDatabase();
  pool = database.pool;
  publisher = new Publisher();
  app = await Miniflux.start(database.url, await publisher.start());
  await install(pool);
  // Everything that people see. Passwords and sessions stay out of the log.
  for (const table of [
    'categories',
    'feeds',
    'entries',
    'enclosures',
    'entry_tombstones',
    'icons',
    'feed_icons',
  ]) {
    await track(pool, table);
  }
  // The time of the last change has no meaning of its own.
  await addRule(pool, { kind: 'ignore', table: 'entries', column: 'changed_at' });
});

afterAll(async () => {
  await app.stop();
  await publisher.stop();
  await database.drop();
});

let round = 0;
beforeEach(async () => {
  round += 1;
  for (const { id } of await app.call<{ id: number }[]>('GET', 'feeds')) {
    await app.call('DELETE', `feeds/${id}`);
  }
  publisher.publish(`news${round}`, 'One', 'Two', 'Three');
  publisher.publish(`music${round}`, 'Song', 'Album');
  news = await app.subscribe(`news${round}`, `News ${round}`);
  music = await app.subscribe(`music${round}`, `Music ${round}`);
});

/** Does something in the app and returns the action that Unwind recorded for it. */
async function mistake(method: string, path: string): Promise<number> {
  const newest = async (): Promise<number> => (await listActions(pool, { limit: 1 }))[0]?.id ?? 0;
  const before = await newest();
  await app.call(method, path);
  const id = await newest();
  expect(id).toBeGreaterThan(before);
  return id;
}

const undo = async (id: number): Promise<ApplyResult> => apply(pool, id, await plan(pool, id));

async function find(title: string): Promise<Article> {
  const found = (await app.articles()).find((article) => article.title === title);
  expect(found, title).toBeDefined();
  return found ?? { id: 0, title, status: 'unread', starred: false };
}

describe('in Miniflux', () => {
  it('marking everything as read is undone, and what was done since stays', async () => {
    await app.call('PUT', 'entries', { entry_ids: [(await find('One')).id], status: 'read' });
    const id = await mistake('PUT', 'users/1/mark-all-as-read');
    expect((await app.articles()).map(({ status }) => status)).toEqual(Array(5).fill('read'));

    await app.call('PUT', `entries/${(await find('Two')).id}/bookmark`);
    publisher.publish(`news${round}`, 'Four');
    await app.call('PUT', `feeds/${news.feed}/refresh`);

    const preview = await plan(pool, id);
    expect(preview.groups).toEqual([]);
    expect(await apply(pool, id, preview)).toMatchObject({ status: 'applied' });
    // It had been read before the mistake.
    expect(await find('One')).toMatchObject({ status: 'read' });
    expect(await find('Two')).toMatchObject({ status: 'unread', starred: true });
    for (const title of ['Three', 'Song', 'Album', 'Four']) {
      expect(await find(title)).toMatchObject({ status: 'unread', starred: false });
    }
  });

  it('a deleted category comes back with its feed and all articles', async () => {
    await app.call('PUT', `entries/${(await find('Song')).id}/bookmark`);
    const before = await app.articles();
    const attachments = async (): Promise<number> =>
      (await pool.query('select from enclosures')).rowCount ?? 0;
    const attached = await attachments();
    const id = await mistake('DELETE', `categories/${music.category}`);
    expect(await app.articles()).toHaveLength(3);

    expect(await undo(id)).toMatchObject({ status: 'applied' });
    expect(await app.articles()).toEqual(before);
    expect(await attachments()).toBe(attached);
    // And the app can go on with it.
    publisher.publish(`music${round}`, 'Concert');
    await app.call('PUT', `feeds/${music.feed}/refresh`);
    expect(await find('Concert')).toMatchObject({ status: 'unread' });
  });

  it('a feed can only come back once its category has, and nothing is half done', async () => {
    const before = await app.articles();
    const feed = await mistake('DELETE', `feeds/${music.feed}`);
    const category = await mistake('DELETE', `categories/${music.category}`);
    const left = await app.articles();

    expect((await undo(feed)).status).not.toBe('applied');
    expect(await app.articles()).toEqual(left);
    expect(await undo(category)).toMatchObject({ status: 'applied' });
    expect(await undo(feed)).toMatchObject({ status: 'applied' });
    expect(await app.articles()).toEqual(before);
  });
});
