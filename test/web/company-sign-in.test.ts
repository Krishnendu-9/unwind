import { addAccount, addCompanyAccount, removeAccount } from '@unwind/core';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { act } from '../support/actions.js';
import { openBrowser } from '../support/browser.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';
import { freePort, PERSON, startDex, type Dex } from '../support/dex.js';
import { serveWith, type RunningUnwind } from '../support/serve.js';

let address: string;
let browser: Browser;
let shop: TestDatabase;
let dex: Dex | undefined;
let unwind: RunningUnwind | undefined;

beforeAll(async () => {
  const port = await freePort();
  address = `http://127.0.0.1:${port}`;
  [browser, shop, dex] = await Promise.all([openBrowser(), createDemoShop(), startDex(address)]);
  unwind = await serveWith({ DATABASE_URL: shop.url, UNWIND_CLIENT_SECRET: dex.client.secret }, [
    ...['--port', String(port), '--address', address],
    ...['--company', dex.issuer, '--client', dex.client.id],
  ]);
});

afterAll(async () => {
  // Undefined if the start failed, and then that is the problem to show.
  await unwind?.stop();
  await dex?.stop();
  await browser.close();
  await shop.drop();
});

async function signIn(page: Page): Promise<void> {
  await page.getByRole('link', { name: "Continue with your company's account" }).click();
  await page.locator('input[name=login]').fill(PERSON.email);
  await page.locator('input[name=password]').fill(PERSON.password);
  await page.locator('button[type=submit]').click();
}

it('signs somebody in at the company, and brings them back to what they had opened', async () => {
  await shop.pool.query(
    "insert into products (name, category, price, stock) values ('Shoe', 'shoes', 10, 1)",
  );
  const mistake = await act(shop.pool, 'rahul', 'Wrong price', 'update products set price = 99');
  await addAccount(shop.pool, { name: 'Ada', role: 'admin' });
  const page = await (await browser.newContext()).newPage();
  page.setDefaultTimeout(60_000);

  // Somebody sent her a link.
  await page.goto(`${address}/#/actions/${mistake}`);
  await signIn(page);
  await page.getByText('have no account here').waitFor();

  await addCompanyAccount(shop.pool, { name: 'Asha', role: 'operator', signIn: PERSON.email });
  await page.goto('about:blank');
  await page.goto(`${address}/#/actions/${mistake}`);
  await signIn(page);
  await page.getByRole('heading', { name: 'Undo: Wrong price' }).waitFor();
  expect(await page.locator('header').innerText()).toContain('Asha');

  await page.getByRole('button', { name: 'Undo this…' }).click();
  await page.getByRole('button', { name: 'Yes, undo it now' }).click();
  await page.getByRole('heading', { name: 'Done. The mistake was undone.' }).waitFor();
  const { rows } = await shop.pool.query(
    'select actor from unwind.action order by id desc limit 1',
  );
  expect(rows).toEqual([{ actor: 'Asha' }]);

  // A new tab of the same browser is signed in already, until she signs out.
  const tab = await page.context().newPage();
  await tab.goto(address);
  await tab.getByRole('heading', { name: 'What was done' }).waitFor();
  await tab.getByRole('button', { name: 'Sign out' }).click();
  await tab.getByLabel('Access token').waitFor();
  await page.reload();
  await page.getByText('You are not signed in').waitFor();
  await removeAccount(shop.pool, 'Asha');
});
