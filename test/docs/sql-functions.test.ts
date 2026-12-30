import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { currentFunctions } from '../support/sql-functions.js';

it('says in packages/core/sql/README.md where each function is now', () => {
  const page = readFileSync('packages/core/sql/README.md', 'utf8');
  const listed = [...page.matchAll(/^\| `(\w+)` +\| \[[^\]]+\]\(([^)]+)\) +\|$/gm)].map(
    ([, name = '', file = '']) => [name, file],
  );
  expect(listed).toEqual([...currentFunctions()].sort(([a], [b]) => (a < b ? -1 : 1)));
});
