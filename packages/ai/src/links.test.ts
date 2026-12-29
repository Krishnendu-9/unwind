import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { findLinks } from './links.js';

// The model is replaced here. Nothing leaves this computer.

const send = vi.fn<typeof fetch>();
const options = { key: 'made-up-key', say: () => undefined, pause: 0 };

beforeEach(() => {
  vi.stubGlobal('fetch', send);
});

afterEach(() => {
  vi.unstubAllGlobals();
  send.mockReset();
});

function answer(text: string, status = 'completed'): void {
  send.mockResolvedValue(
    Response.json({ status, steps: [{ type: 'model_output', content: [{ type: 'text', text }] }] }),
  );
}

const copy = {
  table: 'orders',
  column: 'unit_price',
  sourceTable: 'products',
  sourceColumn: 'price',
  through: 'product_id',
  reason: 'The price on that day.',
};
const counter = { table: 'products', column: 'stock', reason: 'Goes up and down.' };

it('sends the tables as they are and returns the links', async () => {
  answer(JSON.stringify({ copies: [copy], counters: [counter] }));
  expect(await findLinks('create table products (id int);', options)).toEqual({
    copies: [copy],
    counters: [counter],
  });
  const body = JSON.parse(send.mock.calls[0]?.[1]?.body as string) as { input: string };
  expect(body.input).toBe('create table products (id int);');
});

it('does not use an answer that was cut off', async () => {
  answer(JSON.stringify({ copies: [], counters: [] }), 'incomplete');
  await expect(findLinks('', options)).rejects.toThrow('incomplete');
});

it.each([
  'Sure! Here are the links:',
  'null',
  '{"copies": []}',
  '{"copies": [], "counters": [{"table": "a", "column": 7, "reason": ""}]}',
  '{"copies": [{"table": "a"}], "counters": []}',
])('does not use an answer in another form: %s', async (text) => {
  answer(text);
  await expect(findLinks('', options)).rejects.toThrow("can't be used");
});
