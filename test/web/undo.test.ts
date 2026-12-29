import { randomUUID } from 'node:crypto';
import { addAccount, removeAccount } from '@unwind/core';
import type pg from 'pg';
import type { Browser, Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../../packages/cli/src/run.js';
import { act as runSql, placeOrder } from '../support/actions.js';
import { openBrowser } from '../support/browser.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';
import { serveUnwind } from '../support/serve.js';

const token: string = randomUUID();
let browser: Browser;
let shop: TestDatabase;
let pool: pg.Pool;
let page: Page;
let address: string;
let stop: () => Promise<void>;
/** What the browser complained about, such as a blocked file or a crash of the page. */
let complaints: string[];

async function signIn(secret = token): Promise<void> {
  await page.getByLabel('Access token').fill(secret);
  await page.getByRole('button', { name: 'Continue' }).click();
}

beforeAll(async () => {
  browser = await openBrowser();
});

afterAll(async () => {
  await browser.close();
});

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  await pool.query(`
    insert into products (name, category, price, stock) values
      ('Red shoe', 'shoes', 10, 100), ('Blue shoe', 'shoes', 20, 100), ('Hat', 'hats', 5, 100);
    insert into customers (email) values ('asha@example.test'), ('ben@example.test')`);
  await addAccount(pool, { name: 'Asha', role: 'operator', token });
  ({ address, stop } = await serveUnwind(shop.url));
  page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  complaints = [];
  page.on('pageerror', (error) => complaints.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') {
      complaints.push(message.text());
    }
  });
  await page.goto(address);
});

afterEach(async () => {
  await page.close();
  await stop();
  await shop.drop();
});

const act = (actor: string, label: string, sql: string): Promise<number> =>
  runSql(pool, actor, label, sql);

async function shopNow(): Promise<{ prices: number[]; paid: number[] }> {
  const { rows } = await pool.query<{ prices: number[]; paid: number[] }>(`
    select (select array_agg(price::float8 order by id) from products) as prices,
           (select array_agg(unit_price::float8 order by id) from orders) as paid`);
  return rows[0] ?? { prices: [], paid: [] };
}

/** Rahul makes shoes ten times as expensive. Priya corrects one, and two orders copy the price. */
async function wrongPrice(): Promise<number> {
  const id = await act(
    'rahul',
    'Change price of shoes',
    "update products set price = price * 10 where category = 'shoes'",
  );
  await act('priya', 'New price', 'update products set price = 25 where id = 2');
  await act('shop', 'Order', placeOrder(1, 1));
  await act('shop', 'Order', placeOrder(2, 1));
  return id;
}

async function openPreview(): Promise<void> {
  await page.getByRole('link', { name: 'Change price of shoes' }).click();
  await page.getByRole('heading', { name: 'Undo: Change price of shoes' }).waitFor();
}

const undoButton = (): ReturnType<Page['getByRole']> =>
  page.getByRole('button', { name: 'Undo this…' });

async function answerBoth(): Promise<void> {
  await page.getByLabel('Keep the later value').check();
  await page.getByLabel('Change them to the value from before the mistake').check();
}

async function confirm(): Promise<void> {
  await undoButton().click();
  await page.getByRole('button', { name: 'Yes, undo it now' }).click();
}

describe('the web page', () => {
  it('undoes a mistake from the list to the result', async () => {
    await wrongPrice();
    await signIn();
    await openPreview();

    const text = await page.locator('main').innerText();
    expect(text).toContain('Nothing has been changed yet');
    expect(text).toContain('1 product: price goes back to the old value');
    expect(text).toContain('1 product: price was set again later by priya');
    expect(text).toContain('2 orders copied the wrong value into unit price');
    // The row that was asked about has a name, and its values are there to compare.
    const row = page.getByRole('row', { name: /Blue shoe/ });
    expect(await row.innerText()).toMatch(/25\.00\s+20\.00\s+priya/);

    // Nothing is chosen in advance, and the undo waits for every answer.
    expect(await page.getByRole('radio', { checked: true }).count()).toBe(0);
    expect(await undoButton().isDisabled()).toBe(true);
    await page.getByLabel('Keep the later value').check();
    expect(await undoButton().isDisabled()).toBe(true);
    await answerBoth();

    await undoButton().click();
    await page.getByRole('button', { name: 'Go back' }).click();
    expect(await shopNow()).toEqual({ prices: [100, 25, 5], paid: [100, 100] });
    await confirm();

    await page.getByRole('heading', { name: 'Done. The mistake was undone.' }).waitFor();
    expect(await page.locator('main').innerText()).toMatch(
      /What you left as it was\s+1 product: price was set again later by priya/,
    );
    expect(await shopNow()).toEqual({ prices: [10, 25, 5], paid: [10, 10] });

    await page.getByRole('link', { name: 'Back to the list' }).click();
    // The result has lists too, and stays on the screen for a moment.
    const first = page.locator('.actions li').first();
    expect(await first.innerText()).toMatch(/Undo of action \d+: Change price of shoes\s+Asha,/);
    await page.getByText(/^Undone by action \d+\.$/).waitFor();
    expect(complaints).toEqual([]);
  });

  it('asks again if something changed after the preview', async () => {
    await wrongPrice();
    await signIn();
    await openPreview();
    await answerBoth();
    await act('priya', 'New price', 'update products set price = 12 where id = 1');
    await confirm();

    await page.getByRole('alert').getByText('the undo did not happen').waitFor();
    expect(await shopNow()).toEqual({ prices: [12, 25, 5], paid: [100, 100] });
    expect(await page.getByRole('radio', { checked: true }).count()).toBe(0);
    expect(await page.locator('main').innerText()).toContain(
      '2 products: price was set again later by priya',
    );
    await page.getByLabel('Keep the later value').check();
    await page.getByLabel('Leave them as they are').check();
    await confirm();
    await page.getByRole('heading', { name: 'Nothing was changed' }).waitFor();
  });

  it('goes ahead if one more order arrives, and says which one to check', async () => {
    await wrongPrice();
    await signIn();
    await openPreview();
    await answerBoth();
    await act('shop', 'Order', placeOrder(2, 1));
    await confirm();
    await page.getByRole('heading', { name: 'Please check' }).waitFor();
    expect(await page.locator('main').innerText()).toContain('1 order was saved after the preview');
    expect((await shopNow()).paid).toEqual([10, 10, 100]);
  });

  it('says that it does not know if the answer never arrives', async () => {
    await wrongPrice();
    await signIn();
    await openPreview();
    await answerBoth();
    // The undo happens, but its answer is lost on the way back.
    await page.route('**/apply', async (route) => {
      await route.fetch();
      await route.abort('connectionreset');
    });
    await confirm();
    await page.getByRole('heading', { name: 'We don’t know whether the undo happened' }).waitFor();
    expect((await shopNow()).prices).toEqual([10, 25, 5]);
    await page.getByRole('link', { name: 'See the list' }).click();
    await page.getByText('Undo of action').first().waitFor();
  });

  it('shows text from the database as text', async () => {
    const nasty = '<img src=x onerror="document.title=1">';
    await act('eve', nasty, `update products set name = '${nasty}', price = 7 where id = 3`);
    await act('priya', 'Price', 'update products set price = 8 where id = 3');
    await signIn();
    await page.getByText(nasty).waitFor();
    await page.getByRole('link', { name: nasty }).click();
    await page.getByRole('heading', { name: 'Undo:' }).waitFor();
    await page.getByRole('row', { name: /Hat/ }).waitFor();
    expect(await page.locator('img').count()).toBe(0);
    expect(await page.title()).toBe('Unwind');
  });

  it('finds one person’s actions, and older ones', async () => {
    for (let n = 1; n <= 60; n += 1) {
      await act('shop', `Sale ${n}`, 'update products set stock = stock - 1 where id = 3');
    }
    await signIn();
    await page.getByText('Sale 60').waitFor();
    expect(await page.getByText('Sale 1', { exact: true }).count()).toBe(0);
    await page.getByRole('button', { name: 'Show older' }).click();
    await page.getByText('Sale 1', { exact: true }).waitFor();

    await wrongPrice();
    await page.getByLabel('Only what this person did').fill('rahul');
    await page.getByRole('button', { name: 'Show', exact: true }).click();
    await page.getByText('Change price of shoes').waitFor();
    await expect.poll(() => page.locator('.actions li').count()).toBe(1);
  });

  it('does not let anyone in with a wrong token', async () => {
    await signIn('not the right token');
    await page.getByRole('alert').getByText('This access token is not right').waitFor();
    await signIn();
    await page.getByRole('heading', { name: 'What was done' }).waitFor();
    // The token stays in this tab only.
    await page.reload();
    await page.getByRole('heading', { name: 'What was done' }).waitFor();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByLabel('Access token').waitFor();
    expect(await page.evaluate('sessionStorage.length')).toBe(0);
  });

  it('explains that someone has to wait after too many wrong tokens', async () => {
    for (let n = 0; n < 10; n++) {
      await fetch(`${address}/api/actions`, { headers: { authorization: 'Bearer wrong' } });
    }
    await signIn();
    await page
      .getByRole('alert')
      .getByText(/Too many wrong access tokens.*Try again in/)
      .waitFor();
    // It stays in the field, so there is no need to type it again after waiting.
    expect(await page.getByLabel('Access token').inputValue()).toBe(token);
  });

  it('says who is signed in, and shows someone who may only look no way to undo', async () => {
    await wrongPrice();
    await signIn();
    await page.getByText('Asha (operator)').waitFor();
    await page.getByRole('button', { name: 'Sign out' }).click();

    await signIn(await addAccount(pool, { name: 'Vera', role: 'viewer' }));
    await page.getByText('Vera (viewer)').waitFor();
    await openPreview();
    const text = await page.locator('main').innerText();
    expect(text).toContain('2 orders copied the wrong value into unit price');
    expect(text).toContain('Your account may only look');
    expect(await undoButton().count()).toBe(0);
    expect(await page.getByRole('radio').count()).toBe(0);
    expect(complaints).toEqual([]);
  });

  it('signs out when the account is removed', async () => {
    await wrongPrice();
    await signIn();
    await page.getByRole('link', { name: 'Change price of shoes' }).waitFor();
    await removeAccount(pool, 'Asha');
    await page.getByRole('link', { name: 'Change price of shoes' }).click();
    await page.getByRole('alert').getByText('This access token is not right').waitFor();
  });

  it('can be used with the keyboard alone', async () => {
    await act('rahul', 'Rename', "update products set name = 'X' where id = 1");
    await signIn();
    const link = page.getByRole('link', { name: 'Rename' });
    await link.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { name: 'Undo: Rename' }).waitFor();
    await undoButton().focus();
    await page.keyboard.press('Enter');
    await page.getByRole('dialog').waitFor();
    await page.keyboard.press('Escape');
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0);
    await undoButton().focus();
    await page.keyboard.press('Enter');
    await page.getByRole('dialog').waitFor();
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { name: 'Done.' }).waitFor();
  });
});

describe('unwind serve', () => {
  const start = async (env: object, ...args: string[]): Promise<{ code: number; err: string }> => {
    let err = '';
    const code = await run(['serve', ...args], {
      env: { DATABASE_URL: shop.url, ...env },
      user: 'tester',
      out: () => undefined,
      err: (text) => (err += text),
      untilStopped: () => Promise.resolve(),
    });
    return { code, err };
  };

  it('explains what is missing', async () => {
    await removeAccount(pool, 'Asha');
    // It starts, because the account can be added while it runs.
    const none = await start({}, '--port', '0');
    expect(none.code).toBe(0);
    expect(none.err).toContain('unwind user add');
    // Nor does it need the database to start, because that can come back.
    const url = new URL(shop.url);
    url.port = '1';
    const alone = await start({ DATABASE_URL: url.href }, '--port', '0');
    expect(alone.code).toBe(0);
    expect(alone.err).toContain('ECONNREFUSED');
    expect(await start({}, '--port', 'x')).toMatchObject({ code: 2 });
    for (const proxy of ['somewhere', '10.0.0.1/99', '']) {
      const wrong = await start({}, '--proxy', proxy);
      expect(wrong, proxy).toMatchObject({ code: 2 });
      expect(wrong.err).toContain('is not the address of a proxy');
    }
    const taken = await start({}, '--port', new URL(address).port);
    expect(taken.code).toBe(5);
    expect(taken.err).toContain('in use');
  });

  it('warns if other computers can reach it', async () => {
    const local = await start({}, '--port', '0');
    expect(local).toEqual({ code: 0, err: '' });
    const open = await start({}, '--port', '0', '--host', '0.0.0.0');
    expect(open.code).toBe(0);
    expect(open.err).toContain('HTTPS');
    expect(open.err).toContain('--proxy');
    const behind = ['--port', '0', '--proxy', '10.0.0.1, 192.168.0.0/16'];
    expect(await start({}, ...behind)).toEqual({ code: 0, err: '' });
  });

  it('writes down who tried a wrong token, and when', async () => {
    let out = '';
    let err = '';
    const code = await run(['serve', '--port', '0'], {
      env: { DATABASE_URL: shop.url },
      user: 'tester',
      out: (text) => (out += text),
      err: (text) => (err += text),
      untilStopped: async () => {
        await fetch(`${/http:\S+/.exec(out)?.[0] ?? ''}/api/actions`, {
          headers: { authorization: 'Bearer almost-right' },
        });
      },
    });
    expect(code).toBe(0);
    expect(err).toMatch(/^\d{4}-\d\d-\d\dT\S+Z A wrong access token came from 127\.0\.0\.1\.\n$/);
  });
});
