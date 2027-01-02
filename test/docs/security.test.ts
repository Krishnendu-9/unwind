import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const page = readFileSync('SECURITY.md', 'utf8');
const attacks = page.slice(page.indexOf('\n## Attacks'), page.indexOf("\n## What it doesn't"));
const rows = attacks
  .split('\n')
  .filter((line) => line.startsWith('| ') && !/^\| (Someone tries to|-)/.test(line));

it('names a test that exists for every attack in SECURITY.md', () => {
  expect(rows.length).toBeGreaterThan(20);
  const wrong = rows.filter((row) => {
    const [, name, file] =
      /\[([^\]]+)\]\(((?:test|packages)\/[^)]+\.test\.ts)\) *\|$/.exec(row) ?? [];
    // The name has to be the title of a test, and not of one that is skipped.
    const title = `(?:\\bit|\\]\\)|\\))\\('${name?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') ?? ''}',`;
    return !name || !file || !new RegExp(title).test(readFileSync(file, 'utf8'));
  });
  expect(wrong).toEqual([]);
});
