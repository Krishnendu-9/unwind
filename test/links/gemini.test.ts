import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { askGemini } from './gemini.js';
import { question } from './question.js';

// These check the sending and reading. Nothing leaves this computer.

const send = vi.fn<typeof fetch>();
const asked = question('create table a (b int);');

beforeEach(() => {
  vi.stubGlobal('fetch', send);
  vi.stubEnv('GEMINI_API_KEY', 'made-up-key');
  vi.spyOn(console, 'log').mockReturnValue();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  send.mockReset();
});

const reply = {
  status: 'completed',
  steps: [
    { type: 'thought' },
    { type: 'model_output', content: [{ type: 'text', text: '{"copies"' }] },
    { type: 'model_output', content: [{ type: 'text', text: ': []}' }] },
  ],
  usage: { total_input_tokens: 10, total_output_tokens: 5, total_thought_tokens: 7 },
};

it('sends the question, with the key only in a header', async () => {
  send.mockResolvedValue(Response.json(reply));
  expect(await askGemini(asked)).toEqual({
    status: 'completed',
    text: '{"copies": []}',
    inputTokens: 10,
    outputTokens: 12,
  });
  const [address, options] = send.mock.calls[0] ?? [];
  expect(address).not.toContain('made-up-key');
  expect(options?.body).toBe(JSON.stringify(asked));
  expect(new Headers(options?.headers).get('x-goog-api-key')).toBe('made-up-key');
});

it('waits and tries again if there were too many requests', async () => {
  send.mockResolvedValueOnce(new Response('slow down', { status: 429 }));
  send.mockResolvedValueOnce(Response.json(reply));
  expect((await askGemini(asked, 0)).status).toBe('completed');
  expect(send).toHaveBeenCalledTimes(2);
});

it('tries again if no reply comes in time', async () => {
  send.mockRejectedValueOnce(new DOMException('too slow', 'TimeoutError'));
  send.mockResolvedValueOnce(Response.json(reply));
  expect((await askGemini(asked, 0)).status).toBe('completed');
  expect(send).toHaveBeenCalledTimes(2);
});

it('gives up if the limit for the day is used up', async () => {
  send.mockImplementation(() => Promise.resolve(new Response('quota', { status: 429 })));
  await expect(askGemini(asked, 0)).rejects.toThrow('Gemini answered 429: quota');
  expect(send).toHaveBeenCalledTimes(5);
});

it('stops at once if the question or the key is refused', async () => {
  send.mockResolvedValue(new Response('bad key', { status: 400 }));
  await expect(askGemini(asked, 0)).rejects.toThrow('Gemini answered 400: bad key');
  expect(send).toHaveBeenCalledTimes(1);
});

it('sends nothing without a key', async () => {
  vi.stubEnv('GEMINI_API_KEY', '');
  await expect(askGemini(asked)).rejects.toThrow('Set GEMINI_API_KEY first');
  expect(send).not.toHaveBeenCalled();
});
