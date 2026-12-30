import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Laboratory } from '../evaluate.js';
import { Tally } from '../tally.js';
import { history } from './history.js';
import { Company } from './world.js';

/** The same experiment as for the shop, in a database with 18 tables. */

const LANES = 3;
const HISTORIES_PER_LANE = 40;
// Set UNWIND_SEED to repeat a run that failed.
const seed = Number(process.env['UNWIND_SEED'] ?? Date.now() % 2 ** 31);

/** What the rules of this company can't say, or don't. docs/results.md explains most of them. */
const KNOWN_GAPS: readonly string[] = [
  // Somebody typed in a total that they had counted while the number was wrong.
  'stock_levels.on_hand',
  // The price came from the customer's own price list.
  'sales_order_lines.unit_price',
  // The customer had been moved to another region by mistake.
  'sales_orders.region_id',
  'sales_orders.tax_rate',
  // New customers get the first manager that there is.
  'customers.account_manager_id',
  // Calculated from the lines of an order.
  'invoices.total',
  'customers.balance',
];

describe('random histories of the company', () => {
  const tally = new Tally();

  it.concurrent.each(Array.from({ length: LANES }, (_, lane) => seed + lane))(
    'hide an error only where no rule covers it (seed %i)',
    async (laneSeed) => {
      const laboratory = await Laboratory.create(() => Company.create('right'));
      try {
        await fc.assert(
          fc.asyncProperty(history, async (one) => {
            const verdict = await laboratory.evaluate(one);
            tally.add(one, verdict);
            if (verdict.outcome === 'same') {
              const columns = verdict.judgements.unwind.hidden.map((wrong) =>
                wrong.replace(/ \S+ /, '.'),
              );
              expect(columns.filter((column) => !KNOWN_GAPS.includes(column))).toEqual([]);
            }
          }),
          { seed: laneSeed, numRuns: HISTORIES_PER_LANE },
        );
      } finally {
        await laboratory.close();
      }
    },
  );

  it('were really different, and really tested something', () => {
    const { tried, noMistake, distinct } = tally;
    console.log(`seed ${seed}: ${tried} histories, ${tried - noMistake} with a mistake`);
    expect(distinct).toBeGreaterThan(0.95 * (tried - noMistake));
    expect(tally.totals('row-conflict', 'same').histories).toBeGreaterThan(tried / 3);
  });
});
