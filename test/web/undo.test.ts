import { randomUUID } from 'node:crypto';
import { addAccount, removeAccount, renewAccount } from '@unwind/core';
import type { PreviewResponse } from '@unwind/server';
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
  page.setDefaultTimeout(60_000);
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
  it('says that there can be more than an account for some tables sees', async () => {
    await wrongPrice();
    const own = await addAccount(pool, { name: 'Omar', role: 'operator', tables: ['products'] });
    await signIn(own);
    await page.getByRole('link', { name: 'Change price of shoes' }).waitFor();
    const list = await page.locator('main').innerText();
    expect(list).toContain('Your account only sees what changed nothing but products.');
    expect(list).not.toContain('Order');

    await page.getByRole('link', { name: 'Change price of shoes' }).click();
    await page.getByText("tables that your account can't see").waitFor();
    complaints = complaints.filter((text) => !text.includes('403'));
  });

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
    // The old name goes back, and the price is asked about. Both rows are named, as text.
    await page.getByRole('row', { name: /Hat.*<img src=x/ }).waitFor();
    await page.getByRole('row', { name: /Hat.*8\.00/ }).waitFor();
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

  it('lists the actions by day, and says which were undone', async () => {
    await wrongPrice();
    await signIn();
    await openPreview();
    await answerBoth();
    await confirm();
    await page.getByRole('link', { name: 'Back to the list' }).click();
    await page.getByRole('heading', { name: 'Today' }).waitFor();
    const mistake = page.locator('.actions li').filter({ hasText: /^Change price of shoes/ });
    expect(await mistake.innerText()).toMatch(/rahul, .*\s+2 products changed\s+Undone by action/);
    expect(await mistake.getByRole('link').innerText()).toBe('Look');

    // The names are offered, so nobody has to know how they are written.
    expect(await page.locator('datalist option[value="priya"]').count()).toBe(1);
    await page.getByLabel('Only what this person did').fill('priya');
    await page.getByRole('button', { name: 'Show', exact: true }).click();
    await expect.poll(() => page.locator('.actions li').count()).toBe(1);
    await page.getByRole('button', { name: 'Show everyone' }).click();
    await mistake.waitFor();
    expect(await page.getByLabel('Only what this person did').inputValue()).toBe('');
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

  it('says that an access token has run out, and warns a week before', async () => {
    await pool.query("update unwind.account set expires_at = now() + interval '3 days'");
    await signIn();
    await page.getByText('Your access token runs out').waitFor();
    // The list has to be there first. Otherwise its request could be the one that is refused.
    await page.getByText('Loading…').waitFor({ state: 'detached' });

    await pool.query("update unwind.account set expires_at = now() - interval '1 second'");
    await page.reload();
    await page.getByText('This access token has run out').waitFor();
    await signIn();
    await page.getByText('Whoever manages the accounts can renew it').waitFor();
    const fresh = await renewAccount(pool, 'Asha', { days: 90 });
    await signIn(fresh);
    await page.getByRole('heading', { name: 'What was done' }).waitFor();
    expect(await page.getByText('Your access token runs out').count()).toBe(0);
  });

  it('asks a second person to confirm a large undo, with the answers of the first', async () => {
    await stop();
    ({ address, stop } = await serveUnwind(shop.url, '--second-person-over', '2'));
    const secret = randomUUID();
    await addAccount(pool, { name: 'Ben', role: 'operator', token: secret });
    await page.goto(address);
    await wrongPrice();
    await signIn();
    await openPreview();
    await answerBoth();
    await confirm();
    await page.getByRole('heading', { name: 'Waiting for a second person' }).waitFor();
    await page.getByText('Ask someone else who may undo').waitFor();
    expect(await shopNow()).toEqual({ prices: [100, 25, 5], paid: [100, 100] });

    await page.getByRole('link', { name: 'Back to the list' }).click();
    await openPreview();
    await page.getByText('You asked for this undo').waitFor();
    expect(await undoButton().count()).toBe(0);

    await page.getByRole('button', { name: 'Sign out' }).click();
    await signIn(secret);
    await page.getByText('Asha asked for this undo').waitFor();
    expect(await page.getByRole('radio', { checked: true }).count()).toBe(2);
    await confirm();
    await page.getByText('Asked for by Asha, and confirmed by Ben').waitFor();
    expect((await shopNow()).prices).toEqual([10, 25, 5]);
  });

  it('says if the first person also answered for single rows', async () => {
    await stop();
    ({ address, stop } = await serveUnwind(shop.url, '--second-person-over', '0'));
    const secret = randomUUID();
    await addAccount(pool, { name: 'Ben', role: 'operator', token: secret });
    const id = await wrongPrice();
    const ask = async (path: string, body?: object): Promise<unknown> => {
      const reply = await fetch(`${address}/api/actions/${id}/${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          ...(body && { 'content-type': 'application/json' }),
        },
        ...(body && { body: JSON.stringify(body) }),
      });
      return reply.json();
    };
    const view = (await ask('plan')) as PreviewResponse;
    const orders = view.questions.find(({ itemIds }) => itemIds.length === 2);
    await ask('apply', {
      fingerprint: view.fingerprint,
      items: view.questions.flatMap(({ itemIds }) => itemIds),
      answers: { [orders?.id ?? '']: 'restore', [orders?.itemIds[0] ?? '']: 'keep' },
    });

    await page.goto(address);
    await signIn(secret);
    await openPreview();
    await page.getByText('Asha also answered for single rows').waitFor();
    await page.getByLabel('Keep the later value').check();
    await confirm();
    await page.getByRole('heading', { name: 'Waiting for a second person' }).waitFor();
    expect(await shopNow()).toEqual({ prices: [100, 25, 5], paid: [100, 100] });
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

describe('how the web page looks', () => {
  /** How much one color stands out from another: 1 is not at all, 21 is black on white. */
  const contrast = (one: string, other: string): number => {
    const light = (color: string): number => {
      const [r = 0, g = 0, b = 0] = (color.match(/[\d.]+/g) ?? []).map((part) => {
        const value = Number(part) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const [low = 0, high = 0] = [light(one), light(other)].sort((a, b) => a - b);
    return (high + 0.05) / (low + 0.05);
  };
  const styleOf = (selector: string, name: string): Promise<string> =>
    page.evaluate<string>(
      `getComputedStyle(document.querySelector('${selector}')).getPropertyValue('${name}')`,
    );
  const background = (): Promise<string> => styleOf('html', 'background-color');

  it.each(['light', 'dark'] as const)('shows the field and the button in %s mode', async (mode) => {
    await page.emulateMedia({ colorScheme: mode });
    await expect
      .poll(async () => contrast(await background(), 'rgb(0, 0, 0)') > 5)
      .toBe(mode === 'light');
    const field = page.getByLabel('Access token');
    const button = page.getByRole('button', { name: 'Continue' });
    const card = await styleOf('form', 'background-color');
    expect(contrast(await styleOf('form input', 'border-top-color'), card)).toBeGreaterThan(3);
    // Nothing is typed yet, so it can't be pressed, but it has to be seen.
    expect(await button.isDisabled()).toBe(true);
    expect(contrast(await styleOf('form button', 'border-top-color'), card)).toBeGreaterThan(3);

    await field.fill(token);
    const color = await styleOf('form button', 'background-color');
    expect(contrast(color, card)).toBeGreaterThan(3);
    expect(contrast(await styleOf('form button', 'color'), color)).toBeGreaterThan(4.5);
  });

  it('follows the computer until someone chooses, and remembers the choice', async () => {
    await page.emulateMedia({ colorScheme: 'light' });
    const light = await background();
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(background).not.toBe(light);

    await page.getByRole('button', { name: 'Light mode' }).click();
    expect(await background()).toBe(light);
    await signIn();
    await page.getByRole('heading', { name: 'What was done' }).waitFor();
    await page.reload();
    await page.getByRole('button', { name: 'Dark mode' }).waitFor();
    expect(await background()).toBe(light);
    expect(complaints).toEqual([]);
  });

  it('counts the answers, and shows a few rows but not a long list', async () => {
    await pool.query(`
      insert into products (name, category, price, stock)
      select 'Boot ' || n, 'shoes', 30, 100 from generate_series(1, 6) as n`);
    await wrongPrice();
    await signIn();
    await openPreview();
    // Seven prices go back, and one price and two orders are asked about.
    await page.getByRole('row', { name: /Blue shoe/ }).waitFor();
    expect(await page.getByRole('row', { name: /Boot 1/ }).count()).toBe(0);
    await page.getByText('The 7 rows').click();
    await page.getByRole('row', { name: /Boot 1/ }).waitFor();

    await page.getByText('0 of 2 answered').waitFor();
    await page.getByText('Answer 2 more questions first.').waitFor();
    await page.getByLabel('Keep the later value').check();
    await page.getByText('1 of 2 answered').waitFor();
    await answerBoth();
    await page.getByText('2 of 2 answered').waitFor();
    await page.getByText('Every question is answered.').waitFor();
  });

  it('starts both columns at the same height, with the state of the undo above them', async () => {
    await wrongPrice();
    await page.setViewportSize({ width: 1536, height: 900 });
    await signIn();
    await openPreview();
    const box = async (selector: string): Promise<{ top: number; bottom: number }> => {
      const { y = 0, height = 0 } = (await page.locator(selector).first().boundingBox()) ?? {};
      return { top: y, bottom: y + height };
    };
    const left = await box('.facts section');
    expect((await box('.questions section')).top).toBe(left.top);
    // One badge is next to the title, and the other right above the questions.
    const [safe, answered] = [await box('.pill:first-child'), await box('.pill:last-child')];
    expect(safe.top).toBeLessThan((await box('h1')).top);
    expect(answered.top).toBeGreaterThan(safe.bottom);
    expect(answered.bottom).toBeLessThan(left.top);
  });

  it('keeps the bar with the undo button at the bottom of a short page too', async () => {
    await act('rahul', 'Rename', "update products set name = 'X' where id = 1");
    await page.setViewportSize({ width: 1536, height: 900 });
    await signIn();
    await page.getByRole('link', { name: 'Rename' }).click();
    await undoButton().waitFor();
    const bar = await page.locator('.bar').boundingBox();
    expect(bar?.width).toBe(1536);
    expect((bar?.y ?? 0) + (bar?.height ?? 0)).toBeCloseTo(900, 0);
  });

  it.each([360, 1920])('fits a screen that is %i pixels wide', async (width) => {
    await wrongPrice();
    await page.setViewportSize({ width, height: 900 });
    const fits = async (): Promise<void> => {
      const wide = await page.evaluate<number>('document.documentElement.scrollWidth');
      expect(wide).toBeLessThanOrEqual(width);
    };
    await fits();
    await signIn();
    const action = page.locator('.actions li').first();
    await action.waitFor();
    await fits();
    expect((await action.boundingBox())?.width).toBeGreaterThan(width * 0.9);
    await openPreview();
    await fits();
    // However long the preview is, the top bar and the button that ends it are on the screen.
    await page.setViewportSize({ width, height: 500 });
    await page.evaluate('window.scrollTo(0, 200)');
    await expect.poll(() => page.evaluate<number>('window.scrollY')).toBeGreaterThan(100);
    const bar = await page.locator('header').boundingBox();
    expect(bar?.y).toBe(0);
    expect(bar?.height).toBeLessThan(70);
    expect((await page.locator('.bar').boundingBox())?.height).toBeLessThan(80);
    await page.setViewportSize({ width, height: 900 });
    const box = await undoButton().boundingBox();
    expect((box?.y ?? 900) + (box?.height ?? 0)).toBeLessThanOrEqual(900);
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

  it('can log every request for a program, one JSON object on each line', async () => {
    let out = '';
    let err = '';
    const code = await run(['serve', '--port', '0', '--log', 'json'], {
      env: { DATABASE_URL: shop.url },
      user: 'tester',
      out: (text) => (out += text),
      err: (text) => (err += text),
      untilStopped: async () => {
        const root = /http:\S+/.exec(out)?.[0] ?? '';
        await fetch(`${root}/healthz`);
        await fetch(`${root}/api/me`, { headers: { authorization: 'Bearer almost-right' } });
        await pool.query('alter table unwind.account rename column name to gone');
        await fetch(`${root}/api/me`, { headers: { authorization: 'Bearer other' } });
      },
    });
    expect(code).toBe(0);
    expect(err).not.toContain('almost-right');
    const lines = err
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toMatchObject([
      { level: 'info', event: 'request', route: '/healthz', status: 200, account: null },
      {
        level: 'warn',
        event: 'warning',
        message: expect.stringContaining('wrong access') as string,
      },
      { level: 'info', event: 'request', route: '/api/me', status: 401 },
      { level: 'error', event: 'fault', message: expect.stringContaining('name') as string },
      { level: 'info', event: 'request', route: '/api/me' },
    ]);
    expect(lines[3]?.requestId).toBe(lines[4]?.requestId);
    expect(await start({}, '--log', 'xml')).toMatchObject({ code: 2 });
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
