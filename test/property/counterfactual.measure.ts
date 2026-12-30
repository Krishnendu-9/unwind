import fc from 'fast-check';
import { expect, it } from 'vitest';
import { writeResults } from '../support/results.js';
import { Laboratory } from './evaluate.js';
import { history } from './history.js';
import { progress, report } from './report.js';
import { Tally } from './tally.js';
import { World } from './world.js';

const HISTORIES = 10_000;
/** Fixed, so that anyone can repeat the published run. The property test uses a new seed each time. */
const SEED = 20261228;
/** Pairs of databases that work side by side. */
const LANES = 4;

it('measures random histories and writes the numbers into docs/results.md', async () => {
  const histories = fc.sample(history, { numRuns: HISTORIES, seed: SEED });
  const tally = new Tally();
  const next = histories.values();
  await Promise.all(
    Array.from({ length: LANES }, async () => {
      const laboratory = await Laboratory.create(() => World.create());
      // The lanes share one iterator, so each history is taken once.
      for (const one of next) {
        tally.add(one, await laboratory.evaluate(one));
        progress('shop', tally.tried, HISTORIES);
      }
      await laboratory.close();
    }),
  );
  expect(tally.tried).toBe(HISTORIES);

  // Written before anything is checked, so that a bad result can't go unseen.
  await writeResults('counterfactual', report(tally, SEED));
  expect(tally.totals('unwind', 'same').withHidden).toBe(0);
});
