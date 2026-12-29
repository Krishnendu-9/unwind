import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { askGemini } from './gemini.js';
import { question } from './question.js';

// These check the sending and reading. Nothing leaves this computer.

const send = vi.fn<typeof fetch>();
const say = vi.fn<(text: string) => void>();
const asked = question('create table a (b int);');
const options = { key: 'made-up-key', say, pause: 0 };

beforeEach(() => {
  vi.stubGlobal('fetch', send);
});

afterEach(() => {
  vi.unstubAllGlobals();
  send.mockReset();
  say.mockReset();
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
  expect(await askGemini(asked, options)).toEqual({
    status: 'completed',
    text: '{"copies": []}',
    inputTokens: 10,
    outputTokens: 12,
  });
  const [address, request] = send.mock.calls[0] ?? [];
  expect(address).not.toContain('made-up-key');
  expect(request?.body).toBe(JSON.stringify(asked));
  expect(new Headers(request?.headers).get('x-goog-api-key')).toBe('made-up-key');
  expect(say).not.toHaveBeenCalled();
});

it('waits and tries again if there were too many requests, and says so', async () => {
  send.mockResolvedValueOnce(new Response('slow down', { status: 429 }));
  send.mockResolvedValueOnce(Response.json(reply));
  expect((await askGemini(asked, options)).status).toBe('completed');
  expect(send).toHaveBeenCalledTimes(2);
  expect(say).toHaveBeenCalledWith('Gemini answered 429: slow down. Trying again in 0 seconds.');
});

it('tries again if no reply comes in time', async () => {
  send.mockRejectedValueOnce(new DOMException('too slow', 'TimeoutError'));
  send.mockResolvedValueOnce(Response.json(reply));
  expect((await askGemini(asked, options)).status).toBe('completed');
  expect(send).toHaveBeenCalledTimes(2);
});

it('gives up if the limit for the day is used up', async () => {
  send.mockImplementation(() => Promise.resolve(new Response('quota', { status: 429 })));
  await expect(askGemini(asked, options)).rejects.toThrow('Gemini answered 429: quota');
  expect(send).toHaveBeenCalledTimes(5);
});

it('stops at once if the question or the key is refused, and says why in one line', async () => {
  const body = { error: { code: 'invalid_request', message: 'API key not valid.' } };
  send.mockResolvedValue(Response.json(body, { status: 400 }));
  await expect(askGemini(asked, options)).rejects.toThrow(
    /^Gemini answered 400: API key not valid$/,
  );
  expect(send).toHaveBeenCalledTimes(1);
});

it('says that Gemini could not be reached', async () => {
  send.mockRejectedValue(
    new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND') }),
  );
  await expect(askGemini(asked, options)).rejects.toThrow(
    "Gemini can't be reached: getaddrinfo ENOTFOUND",
  );
  expect(send).toHaveBeenCalledTimes(1);
});
