import { createShopServer, setUp } from '@unwind/demo';
import type pg from 'pg';
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openBrowser } from '../support/browser.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { connectAs } from '../support/demo.js';
import { serveUnwind, type RunningUnwind } from '../support/serve.js';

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
  await setUp(db.pool);
  const address = new URL(db.url);
  address.username = address.password = 'unwind_web';
  unwind = await serveUnwind(address.href, token);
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

    await press('Change prices', 'Change the price of all shoes');
    expect(await row('Red shoe')).toMatch(/400\.00/);
    await press('Set price', 'Set the price of Blue shoe');
    await press('Order', 'Order 1 × Red shoe');
    await press('Order', 'Order 1 × Red shoe');
    expect(await page.getByRole('cell', { name: '400.00' }).count()).toBe(3);

    const [undo] = await Promise.all([
      page.waitForEvent('popup'),
      page.getByRole('link', { name: 'Unwind' }).click(),
    ]);
    undo.setDefaultTimeout(10_000);
    await undo.getByLabel('Your name').fill('Stranger');
    await undo.getByLabel('Access token').fill(await page.locator('code').innerText());
    await undo.getByRole('button', { name: 'Continue' }).click();
    await undo.getByRole('link', { name: 'Change the price of all shoes' }).click();
    // Both orders can be recognised, not only counted.
    const orders = undo.getByRole('row', { name: 'asha@example.test, Red shoe' });
    await orders.first().waitFor();
    expect(await orders.count()).toBe(2);
    await undo.getByLabel('Keep the later value').check();
    await undo.getByLabel('Change them to the value from before the mistake').check();
    await undo.getByRole('button', { name: 'Undo this…' }).click();
    await undo.getByRole('button', { name: 'Yes, undo it now' }).click();
    await undo.getByRole('heading', { name: 'Done.' }).waitFor();

    await page.reload();
    expect(await row('Red shoe')).toMatch(/40\.00\s+22/);
    expect(await row('Blue shoe')).toMatch(/42\.00\s+12/);
    // Both orders are still there, at the right price.
    expect(await page.getByRole('cell', { name: '1 × Red shoe' }).count()).toBe(3);
    expect(await page.getByRole('cell', { name: '400.00' }).count()).toBe(0);
  });
});
