import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findAccount, findCompanyAccount } from '@unwind/core';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { run } from '../../packages/cli/src/run.js';
import { act as runSql, placeOrder } from '../support/actions.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

let shop: TestDatabase;
let pool: pg.Pool;
let folder: string;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  folder = await mkdtemp(join(tmpdir(), 'unwind-test-'));
  await pool.query(`
    insert into products (name, category, price, stock) values
      ('Red shoe', 'shoes', 10, 100), ('Blue shoe', 'shoes', 20, 100);
    insert into customers (email) values ('asha@example.test'), ('ben@example.test')`);
});

afterEach(async () => {
  await rm(folder, { recursive: true });
  await shop.drop();
});

interface Outcome {
  code: number;
  out: string;
  err: string;
  asked: string[];
}

/** Runs the tool. With `replies` it acts as if a person sat at a terminal. */
async function unwind(
  args: string[],
  replies?: string[],
  url = shop.url,
  env: Record<string, string> = {},
): Promise<Outcome> {
  const outcome: Outcome = { code: -1, out: '', err: '', asked: [] };
  const left = [...(replies ?? [])];
  outcome.code = await run(args, {
    env: { DATABASE_URL: url, ...env },
    user: 'tester',
    out: (text) => (outcome.out += text),
    err: (text) => (outcome.err += text),
    untilStopped: () => Promise.resolve(),
    ...(replies && {
      ask: (question: string) => {
        outcome.asked.push(question);
        const reply = left.shift();
        return reply === undefined
          ? Promise.reject(new Error(`Unexpected question: ${question}`))
          : Promise.resolve(reply);
      },
    }),
  });
  return outcome;
}

const act = (actor: string, label: string, sql: string): Promise<number> =>
  runSql(pool, actor, label, sql);

async function column<T>(sql: string): Promise<T[]> {
  const { rows } = await pool.query<[T]>({ text: sql, rowMode: 'array' });
  return rows.map(([value]) => value);
}

const prices = (): Promise<number[]> => column('select price::float8 from products order by id');

/** Rahul sets a wrong price, and an order copies it. */
async function wrongPrice(): Promise<string> {
  const id = await act('rahul', 'Wrong price', 'update products set price = 99');
  await act('shop', 'Order', placeOrder(1, 1));
  return String(id);
}

describe('init, track and untrack', () => {
  it('sets up an empty database, and can run again', async () => {
    const empty = await createTestDatabase();
    try {
      await empty.pool.query('create table a (id int primary key); create table b (body text)');
      const missing = await unwind(['log'], undefined, empty.url);
      expect(missing).toMatchObject({ code: 5, out: '' });
      expect(missing.err).toContain('unwind init');

      expect(await unwind(['init'], undefined, empty.url)).toMatchObject({ code: 0, err: '' });
      const again = await unwind(['init'], undefined, empty.url);
      expect(again).toMatchObject({ code: 0 });
      expect(again.out).toContain('already up to date');

      // One table that can't be tracked doesn't stop the others.
      const tracked = await unwind(['track', 'b', 'a'], undefined, empty.url);
      expect(tracked.code).toBe(5);
      expect(tracked.out).toContain('Tracking a');
      expect(tracked.err).toContain('it has no primary key');

      expect(await unwind(['untrack', 'a'], undefined, empty.url)).toMatchObject({ code: 0 });
      const { rows } = await empty.pool.query('select from unwind.tracked_table');
      expect(rows).toHaveLength(0);
    } finally {
      await empty.drop();
    }
  });

  it('can allow TRUNCATE', async () => {
    expect((await unwind(['track', 'orders', '--allow-truncate'])).code).toBe(0);
    await pool.query('truncate orders');
  });
});

describe('log and show', () => {
  it('lists actions and shows one', async () => {
    const id = await wrongPrice();
    const all = await unwind(['log']);
    expect(all.code).toBe(0);
    expect(all.out).toContain('Wrong price\n    2 products changed');
    const some = await unwind(['log', '--since', '3h', '--actor', 'rahul', '--limit', '5']);
    expect(some.out).toContain('Wrong price');
    expect(some.out).not.toContain('Order');

    const shown = await unwind(['show', id]);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain('- id 1: price 10.00 → 99.00');
    expect(await unwind(['show', '999'])).toMatchObject({
      code: 5,
      err: 'There is no action 999\n',
    });
  });
});

describe('plan', () => {
  it('exits 0 if there is nothing to ask, and 3 if there is', async () => {
    const clean = await act('rahul', 'Rename', "update products set name = 'X' where id = 1");
    const plain = await unwind(['plan', String(clean)]);
    expect(plain.code).toBe(0);
    expect(plain.out).toContain('Undo preview');

    const asks = await unwind(['plan', await wrongPrice()]);
    expect(asks.code).toBe(3);
    expect(asks.out).toContain('copied the wrong value');
    expect(await prices()).toEqual([99, 99]);
  });

  it('prints only JSON with --json', async () => {
    const { code, out } = await unwind(['plan', await wrongPrice(), '--json']);
    expect(code).toBe(3);
    expect(JSON.parse(out)).toMatchObject({ summary: { asks: 1 }, action: { actor: 'rahul' } });
  });

  it('never replaces an answers file', async () => {
    const file = join(folder, 'undo.json');
    await writeFile(file, 'mine');
    const { code, err } = await unwind(['plan', await wrongPrice(), '--save', file]);
    expect(code).toBe(5);
    expect(err).toContain('already exists');
    expect(await readFile(file, 'utf8')).toBe('mine');
  });
});

describe('apply', () => {
  it('needs --yes without a terminal, and then undoes a clean action', async () => {
    const id = String(await act('rahul', 'Rename', "update products set name = 'X' where id = 1"));
    const refused = await unwind(['apply', id]);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('--yes');
    expect(await column('select name from products where id = 1')).toEqual(['X']);

    const done = await unwind(['apply', id, '--yes']);
    expect(done).toMatchObject({ code: 0, err: '' });
    expect(done.out).toContain('was undone');
    expect(await column('select name from products where id = 1')).toEqual(['Red shoe']);
    expect(await column('select requested_by from unwind.undo_run')).toEqual(['tester']);

    const again = await unwind(['apply', id, '--yes']);
    expect(again.code).toBe(5);
    expect(again.out).toContain('already undone');
  });

  it('exits 3 if a question is open and nobody can be asked, even with --yes', async () => {
    const id = await wrongPrice();
    const result = await unwind(['apply', id, '--yes']);
    expect(result.code).toBe(3);
    expect(result.err).toContain('--save');
    expect(await prices()).toEqual([99, 99]);
  });

  it('works with a saved preview and its answers', async () => {
    const id = await wrongPrice();
    const file = join(folder, 'undo.json');
    expect((await unwind(['plan', id, '--save', file])).code).toBe(3);

    // Nobody has answered yet.
    const open = await unwind(['apply', id, '--answers', file, '--yes']);
    expect(open.code).toBe(3);
    expect(open.err).toContain('copied the wrong value');

    const saved = JSON.parse(await readFile(file, 'utf8')) as { answers: Record<string, unknown> };
    expect(saved.answers).toEqual({ q1: null });
    saved.answers.q1 = 'restore';
    await writeFile(file, JSON.stringify(saved));
    const done = await unwind(['apply', id, '--answers', file, '--yes', '--actor', 'priya']);
    expect(done).toMatchObject({ code: 0, err: '' });
    expect(await prices()).toEqual([10, 20]);
    expect(await column('select unit_price::float8 from orders')).toEqual([10]);
    expect(await column('select requested_by from unwind.undo_run')).toEqual(['priya']);
  });

  it('accepts answers for single rows instead of the whole question', async () => {
    const id = await wrongPrice();
    await act('shop', 'Order', placeOrder(1, 2));
    const file = join(folder, 'undo.json');
    await unwind(['plan', id, '--save', file]);
    const saved = JSON.parse(await readFile(file, 'utf8')) as {
      questions: { rows: string[] }[];
      answers: Record<string, unknown>;
    };
    const [first = '', second = ''] = saved.questions[0]?.rows ?? [];
    saved.answers[first] = 'restore';
    await writeFile(file, JSON.stringify(saved));
    expect((await unwind(['apply', id, '--answers', file, '--yes'])).code).toBe(3);
    saved.answers[second] = 'keep';
    await writeFile(file, JSON.stringify(saved));
    expect((await unwind(['apply', id, '--answers', file, '--yes'])).code).toBe(0);
    expect(await column('select unit_price::float8 from orders order by id')).toEqual([10, 99]);
  });

  it('exits 4 and changes nothing if the data changed after the saved preview', async () => {
    const id = await wrongPrice();
    const file = join(folder, 'undo.json');
    await unwind(['plan', id, '--save', file]);
    const saved = await readFile(file, 'utf8');
    await writeFile(file, saved.replace('"q1": null', '"q1": "restore"'));
    await act('priya', 'New price', 'update products set price = 12 where id = 1');
    const result = await unwind(['apply', id, '--answers', file, '--yes']);
    expect(result.code).toBe(4);
    expect(result.out).toContain('changed after the preview');
    expect(await prices()).toEqual([12, 99]);
  });

  it.each([
    ['not JSON', 'nonsense'],
    ['bare answers without their preview', '{"q1": "restore"}'],
    ['another action', (saved: string) => saved.replace(/"action": \d+/, '"action": 1')],
    ['an unknown answer', (saved: string) => saved.replace('"q1": null', '"q1": "maybe"')],
    ['an unknown question', (saved: string) => saved.replace('null', '"keep", "q9": "keep"')],
  ])('exits 2 for a wrong answers file: %s', async (_what, change) => {
    const id = await wrongPrice();
    const file = join(folder, 'undo.json');
    await unwind(['plan', id, '--save', file]);
    const saved = await readFile(file, 'utf8');
    await writeFile(file, typeof change === 'string' ? change : change(saved));
    expect((await unwind(['apply', id, '--answers', file, '--yes'])).code).toBe(2);
    expect(await prices()).toEqual([99, 99]);
  });

  it('exits 2 if the answers file does not exist', async () => {
    const id = await wrongPrice();
    const result = await unwind(['apply', id, '--answers', join(folder, 'none.json'), '--yes']);
    expect(result.code).toBe(2);
  });

  it('asks a person at a terminal, and repeats a question it cannot read', async () => {
    const id = await wrongPrice();
    const result = await unwind(['apply', id], ['what?', 'restore', 'y']);
    expect(result).toMatchObject({ code: 0, err: '' });
    expect(result.asked).toHaveLength(3);
    expect(result.out).toContain('Undo preview');
    expect(await column('select unit_price::float8 from orders')).toEqual([10]);
  });

  it('keeps the data if the person just presses Enter, and stops if they say no', async () => {
    const id = await wrongPrice();
    const no = await unwind(['apply', id], ['', '']);
    expect(no.code).toBe(5);
    expect(no.out + no.err).toContain('Nothing was changed');
    expect(await prices()).toEqual([99, 99]);

    expect((await unwind(['apply', id], ['', 'yes'])).code).toBe(0);
    expect(await prices()).toEqual([10, 20]);
    expect(await column('select unit_price::float8 from orders')).toEqual([99]);
  });

  it('exits 5 if the database refuses', async () => {
    // Rows that are already there may keep their price, but it can't be written again.
    await pool.query('alter table products add constraint cheap check (price < 5) not valid');
    const id = String(await act('rahul', 'Free', 'update products set price = 0 where id = 1'));
    const result = await unwind(['apply', id, '--yes']);
    expect(result.code).toBe(5);
    expect(result.out).toContain('Nothing was changed');
  });
});

describe('rules', () => {
  it('adds, lists, rejects and approves rules', async () => {
    await pool.query('delete from unwind.rule');
    for (const args of [
      ['counter', 'products.stock', '--min', '0'],
      ['copy', 'orders.unit_price=products.price', 'via', 'product_id'],
      ['ignore', 'products.updated_at'],
      ['external', 'customers.welcome_sent_at'],
    ]) {
      expect(await unwind(['rules', 'add', ...args])).toMatchObject({ code: 0, err: '' });
    }
    const listed = await unwind(['rules', 'list']);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain('approved  counter public.products.stock, at least 0');
    expect(listed.out).toContain(
      'copy public.orders.unit_price=public.products.price via product_id=id',
    );
    const [id] = await column<string>("select id::text from unwind.rule where kind = 'counter'");
    expect((await unwind(['rules', 'reject', id ?? ''])).code).toBe(0);
    expect((await unwind(['rules', 'list'])).out).toContain('rejected  counter');
    expect((await unwind(['rules', 'approve', id ?? ''])).code).toBe(0);
    expect(await column('select distinct status from unwind.rule')).toEqual(['approved']);
    expect(await column('select distinct approved_by from unwind.rule')).toEqual(['tester']);

    const twice = await unwind(['rules', 'add', 'ignore', 'products.updated_at']);
    expect(twice).toMatchObject({ code: 5, err: 'There is already a rule like this.\n' });
    expect((await unwind(['rules', 'add', 'counter', 'products.name'])).code).toBe(5);
  });
});

describe('rules add redact, and scrub', () => {
  it('stops recording a column, and takes it out of older entries', async () => {
    await act('rahul', 'Typo', "update customers set email = 'secret@example.test' where id = 1");
    const count = (): Promise<number[]> =>
      column(`select count(*)::int from unwind.change
        where concat(old_row, new_row) like '%example.test%'`);
    expect(await count()).toEqual([3]);

    const early = await unwind(['scrub', 'customers.email', '--yes']);
    expect(early.code).toBe(5);
    expect(early.err).toContain('unwind rules add redact');

    const added = await unwind(['rules', 'add', 'redact', 'customers.email']);
    expect(added).toMatchObject({ code: 0, err: '' });
    expect(added.out).toContain('3 older entries');
    expect(added.out).toContain('unwind scrub customers.email');
    expect((await unwind(['rules', 'list'])).out).toContain('redact public.customers.email');

    expect((await unwind(['scrub', 'customers.email'])).code).toBe(2);
    expect(await count()).toEqual([3]);
    const done = await unwind(['scrub', 'customers.email'], ['y']);
    expect(done).toMatchObject({ code: 0, err: '' });
    expect(await count()).toEqual([0]);
    expect((await unwind(['scrub', 'customers.email'])).out).toContain('nothing');
    expect((await unwind(['scrub', 'customers'])).code).toBe(2);
  });
});

describe('trust', () => {
  it('lists, shows, approves and takes back', async () => {
    expect((await unwind(['trust'])).out).toContain('no code that would need approval');
    await pool.query(`
      do $$ begin create role mallory; exception when duplicate_object or unique_violation then null; end $$;
      create function touch() returns trigger language plpgsql as 'begin return new; end';
      alter function touch() owner to mallory;
      create trigger touch before update on products for each row execute function touch()`);
    const name = 'function public.touch()';
    expect((await unwind(['trust'])).out).toBe(`❌ ${name}, by mallory\n`);
    expect((await unwind(['trust', 'function public.tuch()'])).code).toBe(5);

    const refused = await unwind(['trust', name], ['n']);
    expect(refused.out).toContain('begin return new; end');
    expect((await unwind(['trust'])).out).toContain('❌');
    expect(await unwind(['trust', name], ['y'])).toMatchObject({ code: 0, err: '' });
    expect((await unwind(['trust'])).out).toBe(`✅ ${name}, by mallory\n`);
    expect(await column('select trusted_by from unwind.trusted_code')).toEqual(['tester']);

    expect((await unwind(['trust', name, '--remove'])).code).toBe(0);
    expect((await unwind(['trust', name, '--remove'])).code).toBe(5);
    expect((await unwind(['trust', '--remove'])).code).toBe(2);
  });
});

describe('user', () => {
  it('adds, lists and removes accounts, and shows a token only once', async () => {
    expect((await unwind(['user'])).out).toContain('There are no accounts');
    const added = await unwind(['user', 'add', 'Asha Rao', '--role', 'operator']);
    expect(added).toMatchObject({ code: 0, err: '' });
    const token = /^ {2}([\w-]{43})$/m.exec(added.out)?.[1] ?? '';
    expect(await findAccount(pool, token)).toMatchObject({ name: 'Asha Rao', role: 'operator' });

    const list = await unwind(['user']);
    expect(list.out).toMatch(/^Asha Rao +operator +added .+ by tester, runs out .+\n$/);
    expect(list.out).not.toContain(token);
    const twice = await unwind(['user', 'add', 'asha rao', '--role', 'admin']);
    expect(twice.code).toBe(5);
    expect(twice.err).toContain('already an account');

    expect(await unwind(['user', 'remove', 'Asha Rao'])).toMatchObject({ code: 0 });
    expect(await findAccount(pool, token)).toBeUndefined();
    expect((await unwind(['user', 'remove', 'Asha Rao'])).code).toBe(5);
  });

  it('lets a token run out after 90 days unless told otherwise, and renews it', async () => {
    const tokenIn = (out: string): string => /^ {2}([\w-]{43})$/m.exec(out)?.[1] ?? '';
    const daysLeft = async (token: string): Promise<number | undefined> => {
      const at = (await findAccount(pool, token))?.expiresAt;
      return at == null ? undefined : Math.round((Date.parse(at) - Date.now()) / 86_400_000);
    };
    const added = await unwind(['user', 'add', 'Asha', '--role', 'viewer']);
    expect(added.out).toContain('runs out in 90 days');
    expect(await daysLeft(tokenIn(added.out))).toBe(90);

    const renewed = await unwind(['user', 'renew', 'asha', '--days', '7']);
    expect(renewed).toMatchObject({ code: 0, err: '' });
    expect(await findAccount(pool, tokenIn(added.out))).toBeUndefined();
    expect(await daysLeft(tokenIn(renewed.out))).toBe(7);

    const forever = await unwind(['user', 'renew', 'Asha', '--days', 'never']);
    expect(forever.out).toContain('never runs out');
    expect(await findAccount(pool, tokenIn(forever.out))).toMatchObject({ expiresAt: null });
    expect((await unwind(['user', 'renew', 'Ben'])).code).toBe(5);
  });

  it('limits an account to some tables, and changes that later', async () => {
    const added = await unwind([
      ...['user', 'add', 'Asha', '--role', 'viewer'],
      ...['--tables', 'products, public."orders"'],
    ]);
    expect(added).toMatchObject({ code: 0, err: '' });
    const only = ', only sees public.orders, public.products\n';
    expect((await unwind(['user'])).out).toContain(only);
    const renewed = await unwind(['user', 'renew', 'Asha']);
    expect(renewed.code).toBe(0);
    expect((await unwind(['user'])).out).toContain(only);

    const all = await unwind(['user', 'change', 'asha', '--tables', 'all']);
    expect(all).toMatchObject({ code: 0, out: 'asha now sees all tables\n' });
    expect((await unwind(['user'])).out).not.toContain('only sees');
    const some = await unwind(['user', 'change', 'Asha', '--tables', 'orders']);
    expect(some).toMatchObject({ code: 0, out: 'Asha now sees only orders\n' });
    expect((await unwind(['user', 'change', 'Ben', '--tables', 'all'])).code).toBe(5);

    const wrong = await unwind(['user', 'change', 'Asha', '--tables', 'order']);
    expect(wrong.code).toBe(5);
    expect(wrong.err).toContain("doesn't track a table order");
    const admin = await unwind(['user', 'add', 'Ada', '--role', 'admin', '--tables', 'orders']);
    expect(admin.code).toBe(5);
    expect(admin.err).toContain('An admin sees all tables');
  });

  it('adds people who sign in with the company, and changes how somebody signs in', async () => {
    const email = 'asha@example.test';
    const added = await unwind(['user', 'add', 'Asha', '--role', 'viewer', '--sign-in', email]);
    expect(added).toMatchObject({
      code: 0,
      out: `Added Asha as viewer, who signs in with the company's account ${email}\n`,
    });
    expect((await unwind(['user'])).out).toContain(email);
    expect(await findCompanyAccount(pool, email)).toMatchObject({ name: 'Asha', role: 'viewer' });
    const second = await unwind(['user', 'add', 'Ben', '--role', 'viewer', '--sign-in', email]);
    expect(second.code).toBe(5);

    // Without a token, this would leave no way in.
    expect((await unwind(['user', 'change', 'Asha', '--sign-in', 'none'])).code).toBe(5);
    await unwind(['user', 'renew', 'Asha']);
    const none = await unwind(['user', 'change', 'Asha', '--sign-in', 'none']);
    expect(none).toMatchObject({ code: 0, out: 'Asha now needs an access token to sign in\n' });
    expect(await findCompanyAccount(pool, email)).toBeUndefined();
    const both = ['--tables', 'orders', '--sign-in', 'asha.rao@example.test'];
    expect((await unwind(['user', 'change', 'Asha', ...both])).out).toBe(
      'Asha now sees only orders and signs in as asha.rao@example.test\n',
    );
  });

  it.each([
    [['add', 'Asha', '--role', 'viewer', '--sign-in', 'none']],
    [['add', 'Asha', '--role', 'viewer', '--sign-in', 'a@example.test', '--days', '3']],
    [['remove', 'Asha', '--sign-in', 'none']],
    [['add']],
    [['add', 'Asha', '--role', 'viewer', '--days', 'soon']],
    [['renew']],
    [['renew', 'Asha', '--role', 'admin']],
    [['remove', 'Asha', '--days', '3']],
    [['add', 'Asha']],
    [['add', 'Asha', '--role', 'boss']],
    [['add', 'Asha', 'Rao', '--role', 'viewer']],
    [['remove']],
    [['remove', 'Asha', '--role', 'viewer']],
    [['rename', 'Asha']],
    [['change', 'Asha']],
    [['change', 'Asha', '--tables', 'products,,orders']],
    [['change', 'Asha', '--tables', 'all', '--role', 'viewer']],
    [['change', 'Asha', '--tables', 'all', '--days', '3']],
    [['renew', 'Asha', '--tables', 'all']],
    [['--tables', 'all']],
  ])('explains what is wrong with: %j', async (args) => {
    expect((await unwind(['user', ...args])).code).toBe(2);
  });
});

describe('serve', () => {
  const company = ['--company', 'https://login.example.test', '--client', 'unwind'];
  it.each([
    [['--company', 'https://login.example.test']],
    [company],
    [['--claim', 'oid']],
    [[...company, '--address', 'unwind.example.test']],
    [[...company, '--address', 'http://unwind.example.test']],
    [[...company, '--address', 'https://example.test/unwind']],
    [
      [
        '--company',
        'http://login.example.test',
        ...company.slice(2),
        '--address',
        'https://x.test',
      ],
    ],
  ])(
    'does not start with half of what it needs to know the company, or unprotected: %j',
    async (args) => {
      const { code, err } = await unwind(['serve', '--port', '0', ...args]);
      expect(code).toBe(2);
      expect(err).toContain('--');
    },
  );
});

describe('rules suggest', () => {
  const send = vi.fn<typeof fetch>();
  const KEY = { GEMINI_API_KEY: 'made-up-key' };

  /** Stands in for the model. Nothing leaves this computer. */
  function answer(links: object): void {
    const content = [{ type: 'text', text: JSON.stringify(links) }];
    const steps = [{ type: 'model_output', content }];
    send.mockImplementation(() => Promise.resolve(Response.json({ status: 'completed', steps })));
  }

  beforeEach(async () => {
    vi.stubGlobal('fetch', send);
    await pool.query('delete from unwind.rule');
    answer({
      copies: [
        {
          table: 'orders',
          column: 'unit_price',
          sourceTable: 'products',
          sourceColumn: 'price',
          through: 'product_id',
          reason: 'The price\non that day',
        },
      ],
      counters: [{ table: 'products', column: 'name', reason: 'A mistake' }],
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    send.mockReset();
  });

  const suggest = (args: string[], replies?: string[], env = KEY): Promise<Outcome> =>
    unwind(['rules', 'suggest', ...args], replies, shop.url, env);

  it('shows what it would send, asks, and stores suggestions that nobody has approved', async () => {
    const done = await suggest([], ['y']);
    expect(done).toMatchObject({ code: 0, err: '' });
    const { input } = JSON.parse(send.mock.calls[0]?.[1]?.body as string) as { input: string };
    expect(input).toContain('create table products');
    expect(input).not.toMatch(/Red shoe|asha/);
    expect(done.out).toContain(input);
    expect(done.out).toContain('people may read it');
    expect(done.out).toContain(
      'suggested  copy public.orders.unit_price=public.products.price via product_id=id, suggested by AI (The price on that day)',
    );
    expect(done.out).toContain('unwind rules approve');
    expect(done.out).toContain('Left out: counter products.name (A counter must be');
    expect(await column('select status from unwind.rule')).toEqual(['suggested']);

    const again = await suggest(['--yes']);
    expect(again.code).toBe(0);
    expect(again.out).toContain('No new suggestions.');
    expect(again.out).toContain('1 was left out');
  });

  it('describes only the tables that are named', async () => {
    expect((await suggest(['products', '--yes'])).code).toBe(0);
    const body = send.mock.calls[0]?.[1]?.body as string;
    expect(body).toContain('create table products');
    expect(body).not.toContain('create table orders');
  });

  it.each([
    ['after a no', [], ['n'], 5, 'Cancelled'],
    ['with nobody at a terminal', [], undefined, 2, 'Add --yes'],
    ['about an unknown table', ['nonsense', '--yes'], undefined, 5, 'does not exist'],
  ])('sends nothing %s', async (_when, args, replies, code, err) => {
    const outcome = await suggest(args, replies);
    expect(outcome.code).toBe(code);
    expect(outcome.err).toContain(err);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends nothing without a key, or if no table is tracked', async () => {
    const keyless = await unwind(['rules', 'suggest', '--yes']);
    expect(keyless.code).toBe(2);
    expect(keyless.err).toContain('GEMINI_API_KEY');
    await unwind(['untrack', 'products', 'customers', 'orders']);
    const empty = await suggest(['--yes']);
    expect(empty.code).toBe(5);
    expect(empty.err).toContain('unwind track');
    expect(send).not.toHaveBeenCalled();
  });

  it('stores nothing if the model fails', async () => {
    send.mockImplementation(() => Promise.resolve(new Response('no', { status: 400 })));
    const outcome = await suggest(['--yes']);
    expect(outcome).toMatchObject({ code: 5, err: 'Gemini answered 400: no\n' });
    expect(await column('select id from unwind.rule')).toEqual([]);
  });
});

describe('doctor', () => {
  it('exits 0 if all is well, and 5 if something is wrong', async () => {
    const fine = await unwind(['doctor']);
    expect(fine.code).toBe(0);
    expect(fine.out).toContain('No problems found.');
    await pool.query('drop event trigger unwind_on_alter');
    await pool.query('alter table products disable trigger "00_unwind_capture"');
    const broken = await unwind(['doctor']);
    expect(broken.code).toBe(5);
    expect(broken.out).toContain('unwind track public.products');
  });
});

describe('prune', () => {
  it('says what it will delete, and deletes only with --yes or after a yes', async () => {
    await pool.query(`update unwind.action set created_at = now() - interval '40 days',
      xact_start = xact_start - interval '40 days'`);
    await pool.query("update unwind.change set created_at = now() - interval '40 days'");
    const actions = (): Promise<number[]> => column('select count(*)::int from unwind.action');

    const refused = await unwind(['prune', '--older-than', '30d']);
    expect(refused.code).toBe(2);
    expect(refused.out).toContain('1 action');
    expect((await unwind(['prune', '--older-than', '30d'], ['n'])).code).toBe(5);
    expect(await actions()).toEqual([1]);
    expect((await unwind(['prune', '--older-than', '30d'], ['y'])).code).toBe(0);
    expect(await actions()).toEqual([0]);
    const nothing = await unwind(['prune', '--older-than', '30d']);
    expect(nothing).toMatchObject({ code: 0, err: '' });
    expect((await unwind(['prune', '--older-than', '5m', '--yes'])).code).toBe(5);
  });
});

describe('forget', () => {
  it('erases a person, says what is left, and records who did it', async () => {
    await act('shop', 'Order', placeOrder(1, 1));
    const refused = await unwind(['forget', 'customers', '1']);
    expect(refused.code).toBe(2);
    const early = await unwind(['forget', 'customers', '1', '--yes']);
    expect(early.code).toBe(0);
    expect(early.out).toContain('still in customers');
    expect(early.out).toContain('public.orders');

    await pool.query('delete from customers where id = 1');
    const done = await unwind(['forget', 'customers', 'id=1'], ['y']);
    expect(done.code).toBe(0);
    expect(done.out).not.toContain('still in customers');
    expect(
      await column(`select count(*)::int from unwind.change
        where concat(old_row, new_row) like '%asha%'`),
    ).toEqual([0]);
    expect(await column('select distinct erased_by from unwind.erasure')).toEqual(['tester']);
    expect((await unwind(['forget', 'customers', 'idd=1', '--yes'])).code).toBe(5);
  });
});

describe('seal and verify', () => {
  it('keep a file outside the database, and notice when the log no longer fits it', async () => {
    const file = join(folder, 'seals.txt');
    expect((await unwind(['verify'])).out).toContain('no seals yet');
    await wrongPrice();
    expect((await unwind(['seal'])).out).toMatch(/^unwind-seal 1 \S+ \d+ [0-9a-f]{64}$/m);
    // The seal from before is new to this file.
    expect(await unwind(['seal', '--to', file])).toMatchObject({ code: 0, err: '' });
    expect(await unwind(['seal', '--to', file])).toMatchObject({ code: 0, err: '' });
    await wrongPrice();
    expect((await unwind(['seal', '--to', file])).out).toContain('seal 2');
    const kept = await readFile(file, 'utf8');
    expect(kept.trimEnd().split('\n')).toHaveLength(2);

    const good = await unwind(['verify', '--against', file]);
    expect(good).toMatchObject({ code: 0, err: '' });
    expect(good.out).toContain('Seal 2 is the one that was kept');
    expect((await unwind(['verify'])).out).toContain('could have replaced');

    await pool.query("update unwind.action set actor = 'priya' where label = 'Wrong price'");
    const bad = await unwind(['verify', '--against', file]);
    expect(bad.code).toBe(5);
    expect(bad.out).toContain('is not what was sealed');

    await pool.query('delete from unwind.sealed_entry; delete from unwind.seal');
    expect(await unwind(['seal', '--to', file])).toMatchObject({ code: 5, out: '' });
    expect(await column('select count(*)::int from unwind.seal')).toEqual([0]);
    expect(await readFile(file, 'utf8')).toBe(kept);
  });

  it('do not write into a file that holds something else', async () => {
    const file = join(folder, 'letter.txt');
    await writeFile(file, 'Dear Asha');
    await wrongPrice();
    expect((await unwind(['seal', '--to', file])).code).toBe(5);
    expect((await unwind(['verify', '--against', file])).err).toContain('holds no seals');
    expect(await readFile(file, 'utf8')).toBe('Dear Asha');
    expect((await unwind(['verify', '--against', join(folder, 'none.txt')])).code).toBe(5);
    expect((await unwind(['seal', 'now'])).code).toBe(2);
  });
});
