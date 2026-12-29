import { existsSync } from 'node:fs';
import { it } from 'vitest';
import { askGemini } from '../../packages/ai/src/gemini.js';
import { writeResults } from '../support/results.js';
import { askAll } from './ask.js';
import { report } from './report.js';

it('asks the model to find the links, and writes the score into docs/results.md', async () => {
  if (existsSync('.env')) {
    process.loadEnvFile('.env');
  }
  const answers = await askAll((question) => {
    console.log(`Asking about: ${question.input.match(/create table (\w+)/)?.[1] ?? '?'}, ...`);
    const key = process.env.GEMINI_API_KEY;
    if (!key) {
      throw new Error('Set GEMINI_API_KEY first. See .env.example.');
    }
    return askGemini(question, { key, say: console.log });
  }, 'test/links/answers.json');
  const text = report(answers);
  console.log(text);
  await writeResults('links', text);
});
