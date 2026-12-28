import { expect, it } from 'vitest';
import { KEY, readSchema, SCHEMAS, type Links } from './key.js';
import { decide, score, total } from './score.js';

const nothing: Links = { copies: [], counters: [] };
const all = SCHEMAS.map((name) => score(KEY[name], KEY[name]));

it('has 10 schemas with 30 links between them', () => {
  expect(SCHEMAS).toHaveLength(10);
  expect(total(all)).toEqual({ found: 30, missed: 0, wrong: 0 });
});

it('shows the model names and types, without data or explanations', () => {
  for (const name of SCHEMAS) {
    expect(readSchema(name)).not.toMatch(/--|\/\*|'|comment|insert|default/i);
  }
});

it('finds nothing in an empty answer', () => {
  expect(score(KEY.bank, nothing)).toMatchObject({ found: [], wrong: [] });
  expect(score(KEY.bank, nothing).missed).toHaveLength(4);
});

it('counts a copy only if the source and the way to it are right', () => {
  const from = {
    table: 'transfers',
    column: 'from_iban',
    sourceTable: 'accounts',
    sourceColumn: 'iban',
    through: 'from_account_id',
  };
  const answer = (change: object): Links => ({ copies: [{ ...from, ...change }], counters: [] });
  expect(score(KEY.bank, answer({})).found).toEqual([
    'transfers.from_iban = accounts.iban through from_account_id',
  ]);
  for (const change of [
    { through: 'to_account_id' },
    { sourceColumn: 'balance' },
    { sourceTable: 'customers' },
  ]) {
    expect(score(KEY.bank, answer(change))).toMatchObject({
      found: [],
      wrong: [expect.any(String)],
    });
  }
});

it('counts a link of the wrong kind as wrong', () => {
  const answer = { copies: [], counters: [{ table: 'transfers', column: 'from_iban' }] };
  expect(score(KEY.bank, answer)).toMatchObject({
    found: [],
    wrong: ['transfers.from_iban counter'],
  });
});

it('counts the same suggestion once, however it is written', () => {
  const counters = [
    { table: 'accounts', column: 'balance' },
    { table: 'public.accounts', column: 'Balance' },
    { table: 'accounts', column: 'opened_on' },
    { table: 'accounts', column: 'opened_on' },
  ];
  const { found, wrong } = score(KEY.bank, { copies: [], counters });
  expect(found).toEqual(['accounts.balance counter']);
  expect(wrong).toEqual(['accounts.opened_on counter']);
});

it.each([
  [30, 0, 'suggest'],
  [24, 10, 'suggest'],
  [24, 11, 'help'],
  [23, 0, 'help'],
  [15, 0, 'help'],
  [15, 50, 'help'],
  [14, 0, 'none'],
])('decides for %i found and %i wrong: %s', (found, wrong, decision) => {
  expect(decide({ found, wrong })).toBe(decision);
});
