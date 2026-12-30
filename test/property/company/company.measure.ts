import fc from 'fast-check';
import { expect, it } from 'vitest';
import { writeResults } from '../../support/results.js';
import { Laboratory } from '../evaluate.js';
import { missed, progress, summary } from '../report.js';
import { Tally } from '../tally.js';
import { history } from './history.js';
import { type RuleSet } from './rules.js';
import { Company } from './world.js';

const HISTORIES = 2_000;
/** Fixed, so that anyone can repeat the published run. */
const SEED = 20261230;
/** Pairs of databases that work side by side, for each set of rules. */
const LANES = 2;

const number = (n: number): string => n.toLocaleString('en-US');

async function measure(rules: RuleSet): Promise<Tally> {
  const tally = new Tally();
  const next = fc.sample(history, { numRuns: HISTORIES, seed: SEED }).values();
  await Promise.all(
    Array.from({ length: LANES }, async () => {
      const laboratory = await Laboratory.create(() => Company.create(rules));
      for (const one of next) {
        tally.add(one, await laboratory.evaluate(one));
        progress(`company, ${rules} rules`, tally.tried, HISTORIES);
      }
      await laboratory.close();
    }),
  );
  return tally;
}

it('measures the company with right, missing and wrong rules', async () => {
  const [right, missing, wrong] = await Promise.all([
    measure('right'),
    measure('missing'),
    measure('wrong'),
  ]);
  const same = right.totals('unwind', 'same');
  const diverged = right.totals('unwind', 'diverged');
  await writeResults(
    'company',
    `Random histories: ${number(HISTORIES)}, from seed ${SEED}. The mistake changed something in
${number(same.histories + diverged.histories)} of them. In ${number(same.histories)} of these, every later action had the same outcome with and
without the mistake. The table is about those. In the other ${number(diverged.histories)}, Unwind with right rules had a
hidden error in ${number(diverged.withHidden)}.

${summary([
  ['right rules', right],
  ['no rules', missing],
  ['wrong rules', wrong],
])}

What was missed with the right rules:

${missed(right)}

And without rules:

${missed(missing)}
`,
  );
  expect(right.tried).toBe(HISTORIES);
});
