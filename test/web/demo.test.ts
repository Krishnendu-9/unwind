import { createShopServer, setUp } from '@unwind/demo';
import type pg from 'pg';
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openBrowser } from '../support/browser.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { connectAs } from '../support/demo.js';
import { serveUnwind, type RunningUnwind } from '../support/serve.js';

type Box = { x: number; y: number; width: number; height: number };

const token = 'demo-token-for-the-shop';
let browser: Browser;
let db: TestDatabase;
let shopPool: pg.Pool;
let unwind: RunningUnwind;
let shop: ReturnType<typeof createShopServer>;
let shopAddress: string;

beforeAll(async () => {
  browser = await openBrowser();
  db = await createTestDatabase();
  await setUp(db.pool, token);
  const address = new URL(db.url);
  address.username = address.password = 'unwind_web';
  unwind = await serveUnwind(address.href);
  shopPool = connectAs(db, 'shop_app');
  shop = createShopServer(shopPool, { unwindUrl: unwind.address, token });
  shopAddress = await shop.listen({ port: 0, host: '127.0.0.1' });
});

afterAll(async () => {
  await browser.close();
  await shop.close();
  await shopPool.end();
  await unwind.stop();
  await db.drop();
});

describe('the demo', () => {
  it('works for someone who only follows the steps on the page', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(shopAddress);
    const row = async (name: string): Promise<string> =>
      page.getByRole('row').filter({ hasText: name }).first().innerText();
    const press = async (name: string, done: string): Promise<void> => {
      await page.getByRole('button', { name, exact: true }).click();
      await page.getByRole('status').getByText(done).waitFor();
    };

    await press('Change prices', 'Change the price of all games');
    expect(await row('GTA VI')).toMatch(/800\.00/);
    await press('Set price', 'Set the price of GTA Vice City');
    await press('Order', 'Order 1 × GTA VI');
    await press('Order', 'Order 1 × GTA VI');
    expect(await page.getByRole('cell', { name: '800.00' }).count()).toBe(3);

    const [undo] = await Promise.all([
      page.waitForEvent('popup'),
      page.getByRole('link', { name: 'Unwind' }).click(),
    ]);
    undo.setDefaultTimeout(10_000);
    await undo.getByLabel('Access token').fill(await page.locator('code').innerText());
    await undo.getByRole('button', { name: 'Continue' }).click();
    await undo.getByRole('link', { name: 'Change the price of all games' }).click();
    // Both orders can be recognised, not only counted.
    const orders = undo.getByRole('row', { name: 'asha@example.test, GTA VI' });
    await orders.first().waitFor();
    expect(await orders.count()).toBe(2);
    await undo.getByLabel('Keep the later value').check();
    await undo.getByLabel('Change them to the value from before the mistake').check();
    await undo.getByRole('button', { name: 'Undo this…' }).click();
    await undo.getByRole('button', { name: 'Yes, undo it now' }).click();
    await undo.getByRole('heading', { name: 'Done.' }).waitFor();

    await page.reload();
    expect(await row('GTA VI')).toMatch(/80\.00\s+22/);
    expect(await row('GTA Vice City')).toMatch(/12\.00\s+12/);
    // Both orders are still there, at the right price.
    expect(await page.getByRole('cell', { name: '1 × GTA VI' }).count()).toBe(3);
    expect(await page.getByRole('cell', { name: '800.00' }).count()).toBe(0);
  });

  it('fits narrow and wide screens, also with very high prices', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(shopAddress);
    await page.getByLabel('Times').fill('10000');
    await page.getByRole('button', { name: 'Change prices' }).click();
    await page.getByRole('cell', { name: '800,000.00' }).waitFor();
    await page.getByRole('button', { name: 'Order', exact: true }).click();
    await page.getByRole('status').getByText('Order 1 × GTA VI').waitFor();
    // Every system brings its own letters, and those of Verdana are among the widest.
    for (const font of ['system-ui', 'Verdana']) {
      await page.evaluate(`document.documentElement.style.fontFamily = '${font}'`);
      for (const width of [360, 768, 1280, 1920]) {
        await page.setViewportSize({ width, height: 900 });
        const wide = await page.evaluate<number>('document.documentElement.scrollWidth');
        expect(wide, font).toBeLessThanOrEqual(width);
        const table = await page.getByRole('table').last().boundingBox();
        expect((table?.x ?? width) + (table?.width ?? 0), font).toBeLessThan(width);
      }
    }
  });

  it('switches between light and dark, and remembers it', async () => {
    const page = await browser.newPage({ colorScheme: 'dark' });
    page.setDefaultTimeout(10_000);
    const background = (): Promise<string> =>
      page.evaluate<string>('getComputedStyle(document.documentElement).backgroundColor');
    await page.goto(shopAddress);
    // The picture next to the name has arrived.
    expect(await page.evaluate<number>("document.querySelector('header img').naturalWidth")).toBe(
      512,
    );
    const dark = await background();
    await page.getByRole('button', { name: 'Light mode' }).click();
    const light = await background();
    expect(light).not.toBe(dark);

    // The top bar stays while the page scrolls.
    await page.setViewportSize({ width: 1280, height: 500 });
    await page.evaluate('window.scrollTo(0, 400)');
    await expect.poll(() => page.evaluate<number>('window.scrollY')).toBeGreaterThan(300);
    expect((await page.locator('header').boundingBox())?.y).toBe(0);

    // Every form loads the page again.
    await page.getByRole('button', { name: 'Set price' }).click();
    await page.getByRole('status').waitFor();
    expect(await background()).toBe(light);
    await page.getByRole('button', { name: 'Dark mode' }).click();
    expect(await background()).toBe(dark);
  });

  it('shows three rows of each table, and the others by scrolling', async () => {
    const page = await browser.newPage({ viewport: { width: 1536, height: 900 } });
    page.setDefaultTimeout(10_000);
    await page.goto(shopAddress);
    await page.getByRole('button', { name: 'Play the story for me' }).click();
    await page.getByRole('status').waitFor();
    const bottomOf = async (found: ReturnType<typeof page.locator>): Promise<number> => {
      const box = await found.boundingBox();
      return (box?.y ?? 0) + (box?.height ?? 0);
    };
    for (const name of ['Products', 'Latest orders']) {
      const box = page.getByRole('region', { name });
      const rows = box.getByRole('row');
      // The first row holds the titles.
      const third = await bottomOf(rows.nth(3));
      expect(Math.abs(third - (await bottomOf(box)))).toBeLessThan(3);

      await box.focus();
      await page.keyboard.press('End');
      const missing = async (): Promise<number> =>
        (await bottomOf(rows.last())) - (await bottomOf(box));
      await expect.poll(missing).toBeLessThan(1);
      // The titles stay in view.
      const top = (await box.boundingBox())?.y ?? 0;
      expect((await box.getByRole('columnheader').first().boundingBox())?.y).toBeCloseTo(top, 0);
    }
  });

  it('stays where it is after a button, and says in a popup what happened', async () => {
    const page = await browser.newPage({ viewport: { width: 1536, height: 700 } });
    page.setDefaultTimeout(10_000);
    await page.goto(shopAddress);
    const order = page.getByRole('button', { name: 'Order', exact: true });
    await order.scrollIntoViewIfNeeded();
    const scrolled = (): Promise<number> => page.evaluate<number>('window.scrollY');
    const before = await scrolled();
    const place = await order.boundingBox();
    expect(before).toBeGreaterThan(100);
    await order.click();
    const popup = page.getByRole('status');
    await popup.waitFor();
    // The page can be a pixel shorter now, which nobody sees.
    await expect.poll(async () => Math.abs((await scrolled()) - before)).toBeLessThan(2);
    const moved = ((await order.boundingBox())?.y ?? 0) - (place?.y ?? 0);
    expect(Math.abs(moved)).toBeLessThan(2);
    // In the bar at the top, next to the button for light and dark, and not higher than that.
    const boxOf = async (what: string): Promise<Box> => {
      const box = await page.locator(what).boundingBox();
      return box ?? { x: 0, y: 0, width: 0, height: 0 };
    };
    const theme = await boxOf('#theme');
    const gap = async (): Promise<number> => {
      const { x, width } = await boxOf('.notice');
      return theme.x - (x + width);
    };
    await expect.poll(gap).toBeCloseTo(15, 0);
    const notice = await boxOf('.notice');
    expect(notice.y).toBeCloseTo(theme.y, 0);
    expect(notice.height).toBeCloseTo(theme.height, 0);
    // It goes away by itself. What went wrong stays until someone has read it.
    await popup.waitFor({ state: 'hidden' });

    await page.getByLabel('New price').fill('nothing');
    await page.getByRole('button', { name: 'Set price' }).click();
    const problem = page.getByRole('alert');
    await problem.getByText('New price must be a number').waitFor();
    await page.waitForTimeout(6000);
    expect(await problem.isVisible()).toBe(true);
    await page.getByRole('button', { name: 'Close' }).click();
    await problem.waitFor({ state: 'hidden' });
  });

  it('points at the next step of the story', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(shopAddress);
    const next = page.locator('[aria-current=step]');
    for (const [button, title] of [
      ['Change prices', 'Let a colleague react'],
      // Not what the story asks for next.
      ['Order', 'Let a colleague react'],
      ['Set price', 'Let customers order'],
      ['Order', 'Let customers order'],
      ['Order', 'Undo the mistake'],
      ['Change prices', 'Let a colleague react'],
    ] as const) {
      await page.getByRole('button', { name: button, exact: true }).click();
      await page.getByRole('status').waitFor();
      expect(await next.innerText()).toContain(title);
    }
  });
});
