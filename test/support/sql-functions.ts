import { readdirSync, readFileSync } from 'node:fs';

const SQL = 'packages/core/sql';

/** Where the current version of each of Unwind's SQL functions is, by reading the files in order. */
export function currentFunctions(): Map<string, string> {
  const files = [
    ...readdirSync(`${SQL}/migrations`)
      .sort()
      .map((name) => `migrations/${name}`),
    'event_triggers.sql',
  ];
  const found = new Map<string, string>();
  for (const file of files) {
    const text = readFileSync(`${SQL}/${file}`, 'utf8');
    const steps =
      /^(create (?:or replace )?|drop |alter )function unwind\.(\w+)(?:\([^;]*?\)\s+rename to (\w+);)?/gm;
    for (const [, step = '', name = '', newName] of text.matchAll(steps)) {
      if (step === 'drop ') {
        found.delete(name);
      } else if (step === 'alter ' && newName !== undefined) {
        found.set(newName, found.get(name) ?? '');
        found.delete(name);
      } else if (step.startsWith('create')) {
        found.set(name, file);
      }
    }
  }
  return found;
}
