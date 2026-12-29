import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Reply } from '../../packages/ai/src/gemini.js';
import { askAll, type Send } from './ask.js';
import { readSchema, SCHEMAS } from './key.js';

// These check the bookkeeping around the model. No model is asked.

let folder: string;
let file: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'unwind-links-'));
  file = join(folder, 'answers.json');
});

afterEach(() => {
  rmSync(folder, { recursive: true });
});

function reply(status: string, text: string): Reply {
  return { status, text, inputTokens: 10, outputTokens: 5 };
}

const counters = [{ table: 'a', column: 'b', reason: 'c' }];
const complete = reply('completed', JSON.stringify({ copies: [], counters }));

it('asks once about each schema and sends nothing but the tables', async () => {
  const send = vi.fn<Send>().mockResolvedValue(complete);
  const { answers } = await askAll(send, file);
  expect(send.mock.calls.map(([{ input }]) => input)).toEqual(SCHEMAS.map(readSchema));
  expect(answers.bank).toEqual({
    copies: [],
    counters,
    tries: ['completed'],
    inputTokens: 10,
    outputTokens: 5,
  });
});

it('never asks again about a schema that has an answer', async () => {
  const broken = vi
    .fn<Send>()
    .mockResolvedValueOnce(complete)
    .mockRejectedValue(new Error('offline'));
  await expect(askAll(broken, file)).rejects.toThrow('offline');

  const rest = vi.fn<Send>().mockResolvedValue(complete);
  const first = await askAll(rest, file);
  expect(rest).toHaveBeenCalledTimes(SCHEMAS.length - 1);

  const again = vi.fn<Send>();
  expect(await askAll(again, file)).toEqual(first);
  expect(again).not.toHaveBeenCalled();
});

it('asks up to three times for a complete answer, then counts it as nothing found', async () => {
  const send = vi
    .fn<Send>()
    .mockResolvedValue(complete)
    .mockResolvedValueOnce(reply('incomplete', '{"copies": ['))
    .mockResolvedValueOnce(complete)
    .mockResolvedValueOnce(reply('failed', ''))
    .mockResolvedValueOnce(reply('failed', ''))
    .mockResolvedValueOnce(reply('failed', ''));
  const { answers } = await askAll(send, file);
  expect(answers.bookshop).toMatchObject({ counters, tries: ['incomplete', 'completed'] });
  expect(answers.hotel).toMatchObject({
    copies: [],
    counters: [],
    tries: ['failed', 'failed', 'failed'],
    inputTokens: 30,
  });
});

it('refuses to mix answers to different questions', async () => {
  writeFileSync(file, JSON.stringify({ questions: 'older', askedOn: '2026-01-01', answers: {} }));
  await expect(askAll(vi.fn<Send>(), file)).rejects.toThrow('belong to other questions');
});
