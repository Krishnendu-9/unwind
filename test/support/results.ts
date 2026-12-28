import { readFile, writeFile } from 'node:fs/promises';
import { format, resolveConfig } from 'prettier';

const RESULTS = 'docs/results.md';

/** Replaces the part of docs/results.md between the two markers with this name. */
export async function writeResults(name: string, text: string): Promise<void> {
  const page = await readFile(RESULTS, 'utf8');
  const [start, end] = [`<!-- ${name}:start -->`, `<!-- ${name}:end -->`];
  const [before, rest] = page.split(start);
  const after = rest?.split(end)[1];
  if (before === undefined || after === undefined) {
    throw new Error(`${RESULTS} has no place for ${name}`);
  }
  const updated = `${before}${start}\n\n${text}\n\n${end}${after}`;
  await writeFile(
    RESULTS,
    await format(updated, { ...(await resolveConfig(RESULTS)), parser: 'markdown' }),
  );
}
