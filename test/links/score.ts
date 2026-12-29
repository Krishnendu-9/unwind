import type { Links } from './key.js';

/** The pass marks. They were committed before the test was run, and must never change afterwards. */
export const PASS = { found: 24, wrong: 10 };
export const HELP = { found: 15 };

/**
 * suggest: Unwind gets a command that suggests rules, for a person to approve.
 * help: people write the rules. AI may point at columns to look at, but never stores a rule.
 * none: no AI in this part.
 */
export type Decision = 'suggest' | 'help' | 'none';

export interface Score {
  found: string[];
  missed: string[];
  /** Suggested, but not true. */
  wrong: string[];
}

export function score(key: Links, answer: Links): Score {
  const right = describe(key);
  const given = describe(answer);
  return {
    found: [...right].filter((link) => given.has(link)),
    missed: [...right].filter((link) => !given.has(link)),
    wrong: [...given].filter((link) => !right.has(link)),
  };
}

export function total(scores: readonly Score[]): Record<keyof Score, number> {
  const count = (part: keyof Score): number => scores.flatMap((one) => one[part]).length;
  return { found: count('found'), missed: count('missed'), wrong: count('wrong') };
}

export function decide({ found, wrong }: { found: number; wrong: number }): Decision {
  if (found < HELP.found) {
    return 'none';
  }
  return found >= PASS.found && wrong <= PASS.wrong ? 'suggest' : 'help';
}

/** One text for each link, so that the same link always gives the same text. */
function describe({ copies, counters }: Links): Set<string> {
  return new Set([
    ...copies.map(
      ({ table, column, sourceTable, sourceColumn, through }) =>
        `${plain(table)}.${plain(column)} = ${plain(sourceTable)}.${plain(sourceColumn)} through ${plain(through)}`,
    ),
    ...counters.map(({ table, column }) => `${plain(table)}.${plain(column)} counter`),
  ]);
}

/** `public."Orders"` and `orders` are the same name here. */
function plain(name: string): string {
  return name.replaceAll('"', '').split('.').at(-1)?.trim().toLowerCase() ?? '';
}
