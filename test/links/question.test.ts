import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { fingerprint, type Answers } from './ask.js';

// The score in docs/results.md is about one model, with one set of words and settings. If any of them
// changes, the score says nothing about `unwind rules suggest` any more.
it('the product asks exactly what was tested', () => {
  const saved = JSON.parse(readFileSync('test/links/answers.json', 'utf8')) as Answers;
  expect(fingerprint()).toBe(saved.questions);
});
