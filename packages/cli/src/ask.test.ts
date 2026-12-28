import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import { askAt } from './ask.js';
import { Cancelled } from './command.js';

function terminal(): { ask: ReturnType<typeof askAt>; type: (keys: string) => void } {
  const input = new PassThrough();
  return {
    ask: askAt(input, new PassThrough()),
    type: (keys) => setImmediate(() => input.write(keys)),
  };
}

it('returns what is typed, for one question after another', async () => {
  const { ask, type } = terminal();
  type('restore\r');
  expect(await ask('First? ')).toBe('restore');
  type('\r');
  expect(await ask('Second? ')).toBe('');
});

it.each([
  ['Ctrl+C', '\u0003'],
  ['Ctrl+D', '\u0004'],
])('stops on %s', async (_name, key) => {
  const { ask, type } = terminal();
  type(key);
  await expect(ask('Go ahead? ')).rejects.toThrow(Cancelled);
});
