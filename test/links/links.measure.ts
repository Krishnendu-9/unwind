import Anthropic from '@anthropic-ai/sdk';
import { it } from 'vitest';
import { writeResults } from '../support/results.js';
import { askAll } from './ask.js';
import { report } from './report.js';

it('asks the model to find the links, and writes the score into docs/results.md', async () => {
  const client = new Anthropic();
  const answers = await askAll(
    (question) => client.messages.create(question),
    'test/links/answers.json',
  );
  const text = report(answers);
  console.log(text);
  await writeResults('links', text);
});
