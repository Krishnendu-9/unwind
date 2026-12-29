import { findLinks, MODEL } from '@unwind/ai';
import { describeTables, printable, renderRules, saveSuggestions } from '@unwind/core';
import { UsageError } from './args.js';
import { confirm, EXIT, type Context, type Flags } from './command.js';

/** Asks an AI model for rules. A person sees what is sent first, and approves each rule afterwards. */
export async function suggest(
  context: Context,
  names: readonly string[],
  flags: Flags,
): Promise<number> {
  const { pool, env, out } = context;
  const key = env.GEMINI_API_KEY;
  if (!key) {
    throw new UsageError(
      'This asks Google Gemini, so it needs a key. Set GEMINI_API_KEY. A free key: https://aistudio.google.com/apikey',
    );
  }
  const tables = await describeTables(pool, names);
  if (tables.length === 0) {
    throw new Error('No tables are tracked yet. Run: unwind track <table>');
  }
  const text = tables.map(({ sql }) => sql).join('\n');
  out(`This would be sent to Google Gemini (${MODEL}), with a fixed question about it:

${text.split('\n').map(printable).join('\n')}
It holds no data from your rows. With a free key, Google may use what is sent to improve its
products, and people may read it.
`);
  const refused = await confirm(context, flags, 'Send it?');
  if (refused !== undefined) {
    return refused;
  }

  out('Asking. This can take a few minutes.\n');
  const say = (line: string): void => {
    out(`${printable(line)}\n`);
  };
  const links = await findLinks(text, { key, say });
  const { added, known, unusable } = await saveSuggestions(pool, tables, links, { by: MODEL });
  if (added.length === 0) {
    out('No new suggestions.\n');
  } else {
    out(`
${renderRules(added)}
None of them is used yet. AI can be wrong, and a wrong rule makes an undo wrong, so check each one.
Then run unwind rules approve <rule>, or unwind rules reject <rule>.
`);
  }
  if (known > 0) {
    say(
      `${known} ${known === 1 ? 'was' : 'were'} left out, because there is a rule already or it was rejected before.`,
    );
  }
  for (const { suggestion, problem } of unusable) {
    say(`Left out: ${suggestion} (${problem})`);
  }
  return EXIT.ok;
}
