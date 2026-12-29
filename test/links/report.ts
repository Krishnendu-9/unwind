import { question } from '../../packages/ai/src/question.js';
import type { Answers } from './ask.js';
import { KEY, SCHEMAS } from './key.js';
import { decide, score, total, type Decision } from './score.js';

const MEANING: Record<Decision, string> = {
  suggest: 'AI may suggest rules, and a person approves them.',
  help: 'People write the rules. AI may only point at columns to look at.',
  none: 'No AI in this part.',
};
const NOTHING = { copies: [], counters: [] };

/** Writes the score as the Markdown that goes into docs/results.md. */
export function report({ askedOn, answers }: Answers): string {
  const rows = SCHEMAS.map((name) => ({ name, ...score(KEY[name], answers[name] ?? NOTHING) }));
  const { found, missed, wrong } = total(rows);
  const list = (title: string, part: 'missed' | 'wrong'): string => {
    const links = rows.flatMap((row) => row[part].map((link) => `- ${row.name}: \`${link}\``));
    return links.length > 0 ? `\n\n**${title}:**\n\n${links.join('\n')}` : '';
  };
  return `Asked \`${question('').model}\` on ${askedOn}. Found **${found} of ${found + missed}**, with **${wrong} wrong** suggestions.
**Outcome: ${MEANING[decide({ found, wrong })]}**

| Schema | Found | Missed | Wrong |
| --- | --- | --- | --- |
${rows
  .map(
    (row) => `| ${row.name} | ${row.found.length} | ${row.missed.length} | ${row.wrong.length} |`,
  )
  .join('\n')}${list('Missed', 'missed')}${list('Wrong', 'wrong')}`;
}
