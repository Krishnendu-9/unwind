import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addAccount } from '@unwind/core';
import { createServer } from '../support/contract.js';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../../packages/cli/src/run.js';
import { act, placeOrder } from '../support/actions.js';
import type { TestDatabase } from '../support/database.js';
import { createDemoShop } from '../support/demo.js';

let shop: TestDatabase;
let pool: pg.Pool;

beforeEach(async () => {
  shop = await createDemoShop();
  pool = shop.pool;
  await pool.query(`
    insert into products (name, category, price, stock) values ('Red shoe', 'shoes', 10, 100);
    insert into customers (email) values ('asha@example.test')`);
});

afterEach(async () => {
  await shop.drop();
});

/** Runs the tool as if a person sat at a terminal, and returns everything that this person sees. */
async function seenBy(args: string[], replies?: string[]): Promise<string> {
  let seen = '';
  const left = [...(replies ?? [])];
  await run(args, {
    env: { DATABASE_URL: shop.url },
    user: 'tester',
    out: (text) => (seen += text),
    err: (text) => (seen += text),
    untilStopped: () => Promise.resolve(),
    ...(replies && {
      ask: (question: string) => {
        seen += `${question}\n`;
        return Promise.resolve(left.shift() ?? 'n');
      },
    }),
  });
  return seen;
}

describe('someone who hides code from the person who approves it', () => {
  beforeEach(async () => {
    await pool.query(`
      do $$ begin create role mallory; exception when duplicate_object or unique_violation then null; end $$;
      grant usage, create on schema public to mallory;
      alter table products owner to mallory`);
  });

  async function review(body: string): Promise<string> {
    const client = await pool.connect();
    try {
      await client.query('set role mallory');
      await client.query(
        `create function touch() returns trigger language plpgsql as ${client.escapeLiteral(body)};
         create trigger t after update on products for each row execute function touch()`,
      );
    } finally {
      await client.query('reset role');
      client.release();
    }
    return seenBy(['trust', 'function public.touch()'], ['n']);
  }

  it('cannot pass it off as part of a comment', async () => {
    // For PostgreSQL, a carriage return alone ends a comment. A terminal jumps back to the start of
    // the line, or shows nothing at all.
    const seen = await review(
      "begin -- Keep the time.\r raise exception 'this runs';\r\n  return new; end",
    );
    await expect(pool.query('update products set price = 1')).rejects.toThrow('this runs');
    const lines = seen.split('\n').map((line) => line.trim());
    expect(lines).toContain("raise exception 'this runs';");
    expect(lines).toContain('return new; end$function$');
    // Ordinary line ends of Windows are nothing to worry about.
    expect(seen).not.toContain("can't be seen");
  });

  it('cannot use characters that nobody sees', async () => {
    const seen = await review(
      'begin perform now\u200b(), a\u00a0b, "\u202e\u2066\u{e0041}\u3164\u001b[8m";\treturn new; end',
    );
    expect(seen).toContain(
      'now\\u{200b}(), a\\u{a0}b, "\\u{202e}\\u{2066}\\u{e0041}\\u{3164}\\u{1b}[8m";',
    );
    expect(seen).toContain("has characters that can't be seen");
  });
});

describe('someone who chooses names to fake what the command line prints', () => {
  /** Clears the screen, colours the text, changes the window's title and starts a new line. */
  const NASTY = 'x\u001b[2J\u009b31m\u001b]0;t\u0007\u202e\u200b\nAction 1 was undone';

  it('cannot do it with any command', async () => {
    const label = 'Wrong price';
    const table = `"odd${NASTY}"`;
    await pool.query(`
      create table ${table} (id int primary key, product_id int references products);
      insert into ${table} values (1, 1)`);
    const id = String(await act(pool, NASTY, label, 'update products set price = 99'));
    await act(pool, NASTY, NASTY, 'update products set price = 98');
    await act(pool, 'shop', 'Order', placeOrder(1, 1));
    await pool.query(
      `create function refuse() returns trigger language plpgsql as
         $$ begin raise exception '%', new.name using hint = new.name; end $$`,
    );
    const folder = await mkdtemp(join(tmpdir(), 'unwind-test-'));
    const file = join(folder, 'undo.json');
    try {
      const outputs = [
        await seenBy(['track', `public.${table}`]),
        await seenBy(['log']),
        await seenBy(['show', '2', '--expand']),
        await seenBy(['plan', id, '--expand']),
        await seenBy(['plan', id, '--save', file]),
        await seenBy(['plan', id, '--json']),
        await seenBy(['apply', id]),
        await seenBy(['apply', id, '--answers', file, '--yes']),
        await seenBy(['doctor']),
        await seenBy(['trust']),
        await seenBy(['rules', 'list']),
        await seenBy(['forget', 'products', '1'], ['n']),
        await seenBy(['untrack', `public.${table}`]),
      ];
      // An app trigger that complains with a text of its own, in the middle of an undo.
      await pool.query('update products set name = $1', [NASTY]);
      await pool.query(
        'create trigger r before update on products for each row execute function refuse()',
      );
      outputs.push(await seenBy(['apply', id], ['restore', 'restore', 'yes']));
      expect(outputs.at(-1)).toContain('Action 1 was undone');
      outputs.push(await readFile(file, 'utf8'));

      for (const text of outputs) {
        expect(text).not.toBe('');
        expect(text).not.toMatch(/[^\P{C}\n]/u);
        expect(text).not.toMatch(/^\s*Action 1 was undone/m);
      }
      // A program that reads the plan still gets exactly what was there.
      const json = JSON.stringify(JSON.parse(outputs[5] ?? ''));
      expect(json).toContain(JSON.stringify(NASTY).slice(1, -1));
    } finally {
      await rm(folder, { recursive: true });
    }
  });
});

describe('someone who looks for a right that was given by accident', () => {
  it('finds only the ones on this list', async () => {
    // Whoever adds a migration has to add its rights here, and so has to think about them.
    const { rows } = await pool.query<{ found: string }>(`
      select format('%s: %s %s', a.grantee, lower(a.privilege_type), a.name) as found
      from (
        select coalesce(nullif(x.grantee, 0)::regrole::text, 'everyone') as grantee,
               x.privilege_type, p.proname as name
        from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
        where p.pronamespace = 'unwind'::regnamespace and x.grantee <> p.proowner
        union all
        select coalesce(nullif(x.grantee, 0)::regrole::text, 'everyone'), x.privilege_type, c.relname
        from pg_class c, aclexplode(c.relacl) x
        where c.relnamespace = 'unwind'::regnamespace and x.grantee <> c.relowner
          and not (x.grantee = 'unwind_operator'::regrole and x.privilege_type = 'SELECT')
        union all
        select coalesce(nullif(x.grantee, 0)::regrole::text, 'everyone'), x.privilege_type, 'the schema'
        from pg_namespace n, aclexplode(n.nspacl) x
        where n.nspname = 'unwind' and x.grantee <> n.nspowner
      ) a order by 1`);
    const operator = rows.map(({ found }) => found).filter((f) => f.startsWith('unwind_operator'));
    const others = rows.map(({ found }) => found).filter((f) => !f.startsWith('unwind_operator'));
    expect(others).toEqual([
      'unwind_ai: insert rule',
      'unwind_ai: usage the schema',
      'unwind_app: execute record_refusal',
      'unwind_app: usage the schema',
    ]);
    expect(operator).toMatchInlineSnapshot(`
      [
        "unwind_operator: execute add_rule",
        "unwind_operator: execute add_seal",
        "unwind_operator: execute cells",
        "unwind_operator: execute check_rule",
        "unwind_operator: execute check_rule_columns",
        "unwind_operator: execute current_action",
        "unwind_operator: execute current_cells",
        "unwind_operator: execute decide_rule",
        "unwind_operator: execute exact_time",
        "unwind_operator: execute find_account",
        "unwind_operator: execute find_company_account",
        "unwind_operator: execute find_undo_request",
        "unwind_operator: execute finish_undo",
        "unwind_operator: execute foreign_code",
        "unwind_operator: execute foreign_code_now",
        "unwind_operator: execute gains_nothing",
        "unwind_operator: execute has_accounts",
        "unwind_operator: execute is_harmless",
        "unwind_operator: execute primary_key",
        "unwind_operator: execute qualified_name",
        "unwind_operator: execute record_attempt",
        "unwind_operator: execute recordable",
        "unwind_operator: execute request_undo",
        "unwind_operator: execute require_column",
        "unwind_operator: execute schema_drift",
        "unwind_operator: execute sees_all_rows",
        "unwind_operator: execute table_layout",
        "unwind_operator: insert rule",
        "unwind_operator: update rule",
        "unwind_operator: usage the schema",
      ]
    `);
    const { rows: accounts } = await pool.query(
      "select has_table_privilege('unwind_operator', 'unwind.account', 'select') as readable",
    );
    expect(accounts).toEqual([{ readable: false }]);
  });

  it('cannot slip own code into functions that run with more rights', async () => {
    const { rows } = await pool.query(`
      select proname from pg_proc
      where pronamespace = 'unwind'::regnamespace and prosecdef
        and not coalesce('search_path=pg_catalog, pg_temp' = any (proconfig), false)`);
    expect(rows).toEqual([]);
  });
});

describe('someone who sends very large requests', () => {
  it('is refused where nothing large is needed', async () => {
    const token = randomUUID();
    await addAccount(pool, { name: 'ben', role: 'viewer', token });
    const server = await createServer(pool, { webRoot: 'packages/web' });
    try {
      const reply = await server.inject({
        method: 'POST',
        url: '/api/actions/1/plan',
        headers: { authorization: `Bearer ${token}` },
        payload: { padding: 'x'.repeat(1_000_000) },
      });
      expect(reply.statusCode).toBe(413);
    } finally {
      await server.close();
    }
  });
});
