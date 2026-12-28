import { readFile, writeFile } from 'node:fs/promises';
import fc from 'fast-check';
import { format, resolveConfig } from 'prettier';
import { expect, it } from 'vitest';
import { Laboratory } from './evaluate.js';
import { history } from './history.js';
import { report } from './report.js';
import { Tally } from './tally.js';

const HISTORIES = 10_000;
/** Fixed, so that anyone can repeat the published run. The property test uses a new seed each time. */
const SEED = 20261228;
/** Pairs of databases that work side by side. */
const LANES = 4;

const RESULTS = 'docs/results.md';
const MEASURED = /(?<=<!-- counterfactual:start -->\n)[\s\S]*(?=<!-- counterfactual:end -->)/;

it('measures random histories and writes the numbers into docs/results.md', async () => {
  const histories = fc.sample(history, { numRuns: HISTORIES, seed: SEED });
  const tally = new Tally();
  const next = histories.values();
  await Promise.all(
    Array.from({ length: LANES }, async () => {
      const laboratory = await Laboratory.create();
      // The lanes share one iterator, so each history is taken once.
      for (const one of next) {
        tally.add(one, await laboratory.evaluate(one));
      }
      await laboratory.close();
    }),
  );
  expect(tally.tried).toBe(HISTORIES);

  // Written before anything is checked, so that a bad result can't go unseen.
  const page = await readFile(RESULTS, 'utf8');
  expect(page).toMatch(MEASURED);
  const updated = page.replace(MEASURED, () => `\n${report(tally, SEED)}\n`);
  await writeFile(
    RESULTS,
    await format(updated, { ...(await resolveConfig(RESULTS)), parser: 'markdown' }),
  );
  expect(tally.totals('unwind', 'same').withHidden).toBe(0);
});
