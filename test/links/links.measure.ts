import { existsSync } from 'node:fs';
import { it } from 'vitest';
import { writeResults } from '../support/results.js';
import { askAll } from './ask.js';
import { askGemini } from './gemini.js';
import { report } from './report.js';

it('asks the model to find the links, and writes the score into docs/results.md', async () => {
  if (existsSync('.env')) {
    process.loadEnvFile('.env');
  }
  const answers = await askAll((question) => {
    console.log(`Asking about: ${question.input.match(/create table (\w+)/)?.[1] ?? '?'}, ...`);
    return askGemini(question);
  }, 'test/links/answers.json');
  const text = report(answers);
  console.log(text);
  await writeResults('links', text);
});
