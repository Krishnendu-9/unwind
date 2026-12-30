import { apply, InvalidAnswersError, plan, runAction, track } from '@unwind/core';
import fc from 'fast-check';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { loadChanges } from '../../packages/core/src/loader/log-entries.js';
import { foldChanges } from '../../packages/core/src/planner/fold.js';
import { inTransaction } from '../../packages/core/src/transaction.js';
import { createDemoShop } from '../support/demo.js';

/**
 * The planner works out in TypeScript what an action did to each row, and the database does the same
 * in SQL before it accepts an undo. If they disagreed, an honest undo would be refused. Rows that
 * move from key to key are the hard part, and the shop has none, so this test has its own table.
 */

const LANES = 3;
const HISTORIES_PER_LANE = 80;
// Set UNWIND_SEED to repeat a run that failed.
const seed = Number(process.env['UNWIND_SEED'] ?? Date.now() % 2 ** 31);

const key = fc.integer({ min: 1, max: 5 });
const guest = fc.constantFrom('asha', 'ben', 'eve');
const step = fc.oneof(
  fc
    .record({ key, guest })
    .map(
      ({ key: id, guest: name }) =>
        `insert into seat select ${id}, '${name}', 'x' where not exists (select from seat where id = ${id})`,
    ),
  fc
    .record({ key, guest })
    .map(({ key: id, guest: name }) => `update seat set guest = '${name}' where id = ${id}`),
  fc
    .record({ key, guest })
    .map(({ key: id, guest: name }) => `update seat set secret = '${name}' where id = ${id}`),
  key.map((id) => `delete from seat where id = ${id}`),
  {
    weight: 3,
    arbitrary: fc
      .record({ from: key, to: key })
      .map(
        ({ from, to }) =>
          `update seat set id = ${to} where id = ${from} and not exists (select from seat where id = ${to})`,
      ),
  },
  // Two rows exchange their keys in one statement.
  {
    weight: 2,
    arbitrary: fc
      .record({ a: key, b: key })
      .map(
        ({ a, b }) =>
          `update seat set id = ${a + b} - id where id in (${a}, ${b}) and (select count(*) from seat where id in (${a}, ${b})) = 2`,
      ),
  },
  // From here on, one column isn't logged any more.
  fc.constant(
    `insert into unwind.rule (kind, table_name, column_name) select 'redact', 'public.seat', 'secret'
     where not exists (select from unwind.rule where kind = 'redact')`,
  ),
);
const steps = fc.array(step, { minLength: 1, maxLength: 10 });
// Whether to restore, question by question. Without an entry, the answer is yes.
const decisions = fc.oneof(
  fc.constant<boolean[]>([]),
  fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
);

async function act(pool: pg.Pool, statements: readonly string[]): Promise<number | null> {
  return runAction(pool, { label: 'Move', actor: 'rahul' }, async (tx) => {
    for (const statement of statements) {
      await tx.query(statement);
    }
    const { rows } = await tx.query<{ id: number }>(
      'select id::int as id from unwind.action where txid = pg_current_xact_id()',
    );
    return rows[0]?.id ?? null;
  });
}

const sorted = (values: readonly string[]): string[] => [...values].sort();
const shown = (cells: object | null): unknown => cells && sorted(Object.entries(cells).map(String));

describe('what an action did to each row', () => {
  let undone = 0;
  let moved = 0;
  let putBack = 0;

  it.concurrent.each(Array.from({ length: LANES }, (_, lane) => seed + lane))(
    'is the same in the planner and in the database (seed %i)',
    async (laneSeed) => {
      const shop = await createDemoShop();
      const { pool } = shop;
      await pool.query(
        'create table seat (id int primary key deferrable, guest text, secret text)',
      );
      await track(pool, 'seat');
      try {
        await fc.assert(
          fc.asyncProperty(steps, steps, decisions, async (mistake, later, decided) => {
            await pool.query(`
              delete from unwind.rule where kind = 'redact';
              delete from seat; insert into seat select n, 'guest ' || n, 'x' from generate_series(1, 3) n`);
            const id = await act(pool, mistake);
            await act(pool, later);
            if (id === null) {
              return;
            }

            const changes = await inTransaction(pool, (tx) => loadChanges(tx, id));
            const { rows } = await pool.query<Record<string, unknown>>(
              `select pk::text as pk, current_pk::text as "currentPk", unwind.cells(before_row) as before,
                      unwind.cells(after_row) as after, unrecorded, changed
               from unwind.net_changes($1)`,
              [id],
            );
            const inDatabase = rows.map(({ pk, currentPk, before, after, unrecorded, changed }) => {
              const hidden = sorted(unrecorded as string[]);
              const hiddenChanges = hidden.filter((name) => (changed as string[]).includes(name));
              const cells = [shown(before as object | null), shown(after as object | null)];
              return JSON.stringify([pk, currentPk, ...cells, hidden, hiddenChanges]);
            });
            const inPlanner = foldChanges(changes).map((row) =>
              JSON.stringify([
                row.pk,
                row.currentPk,
                shown(row.before),
                shown(row.after),
                sorted(row.unrecorded),
                sorted(row.unrecordedChanges),
              ]),
            );
            expect(sorted(inDatabase)).toEqual(sorted(inPlanner));
            moved += changes.some(({ newPk }) => newPk !== null) ? 1 : 0;

            // And so the database confirms every undo that the planner offers.
            const preview = await plan(pool, id);
            const questions = preview.items.filter((item) => item.kind === 'ask');
            expect(new Set(questions.map(({ id: name }) => name)).size).toBe(questions.length);
            // Whatever comes back has to be a row that was there before the action.
            for (const item of preview.items) {
              const write = item.kind === 'ask' ? item.write : item;
              if (write?.kind === 'reinsert_row') {
                expect(['1', '2', '3']).toContain(write.row['id']);
                expect(write.row['guest']).toBe(`"guest ${write.row['id'] ?? ''}"`);
                putBack += 1;
              }
            }
            const answers = Object.fromEntries(
              questions
                .filter((item, i) => item.write && (decided[i] ?? true))
                .map((item) => [item.id, 'restore' as const]),
            );
            try {
              const result = await apply(pool, id, preview, { answers });
              expect(result.status === 'failed' ? result.reason : '').toBe('');
              undone += result.status === 'applied' ? 1 : 0;
            } catch (error) {
              // Some answers can't be carried out together. That is decided before any writing.
              if (!(error instanceof InvalidAnswersError)) {
                throw error;
              }
            }
          }),
          { seed: laneSeed, numRuns: HISTORIES_PER_LANE },
        );
      } finally {
        await shop.drop();
      }
    },
  );

  it('was tested with enough rows that moved, and enough undos', () => {
    const tried = LANES * HISTORIES_PER_LANE;
    console.log(`seed ${seed}: ${tried} histories, ${moved} with moved rows, ${undone} undone`);
    expect(moved).toBeGreaterThan(tried / 4);
    expect(undone).toBeGreaterThan(tried / 4);
    expect(putBack).toBeGreaterThan(tried / 12);
  });
});
