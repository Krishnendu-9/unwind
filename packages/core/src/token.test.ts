import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { findTokenProblem } from './token.js';

it.each(['', 'secret', 'x'.repeat(15)])("refuses '%s', which is too short", (token) => {
  expect(findTokenProblem(token)).toContain('at least 16 characters');
});

it.each([
  'aaaaaaaaaaaaaaaa',
  '                    ',
  '1234567890123456',
  '9876543210987654321',
  'abcdefghijklmnopqrstuvwxyz',
  'abababababababababababab',
  'passwordpassword',
  'secretsecretsecretsecret',
])("refuses '%s', which is easy to guess", (token) => {
  expect(findTokenProblem(token)).toContain('easy to guess');
});

it('accepts random ones, and words that make a long one', () => {
  for (let n = 0; n < 1000; n++) {
    expect(findTokenProblem(randomUUID())).toBeUndefined();
    expect(findTokenProblem(randomBytes(16).toString('hex'))).toBeUndefined();
    expect(findTokenProblem(randomBytes(16).toString('base64url'))).toBeUndefined();
  }
  for (const token of ['demo-token-for-the-shop', 'only-for-this-check']) {
    expect(findTokenProblem(token)).toBeUndefined();
  }
});
