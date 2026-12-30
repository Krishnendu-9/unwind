import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Laboratory, type Verdict } from './evaluate.js';
import { EMAILS, history, type History, type Operation } from './history.js';
import type { Judgement } from './judge.js';
import { Tally } from './tally.js';
import { World } from './world.js';

/**
 * Each history runs twice: once with the mistake, which is then undone, and once without it. After
 * the undo, every value must be the same in both, or a person must have been asked about it.
 */

const LANES = 3;
const HISTORIES_PER_LANE = 120;
// Set UNWIND_SEED to repeat a run that failed.
const seed = Number(process.env['UNWIND_SEED'] ?? Date.now() % 2 ** 31);

describe('random histories', () => {
  const tally = new Tally();

  it.concurrent.each(Array.from({ length: LANES }, (_, lane) => seed + lane))(
    'leave no hidden error if later actions had the same outcome (seed %i)',
    async (laneSeed) => {
      const laboratory = await Laboratory.create(() => World.create());
      try {
        await fc.assert(
          fc.asyncProperty(history, async (one) => {
            const verdict = await laboratory.evaluate(one);
            tally.add(one, verdict);
            if (verdict.outcome === 'same') {
              expect(verdict.judgements.unwind.hidden).toEqual([]);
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
    const same = tally.totals('row-conflict', 'same');
    console.log(
      `seed ${seed}: ${tried} histories, ${tried - noMistake} with a mistake, ${distinct} distinct`,
    );
    expect(distinct).toBeGreaterThan(0.95 * (tried - noMistake));
    expect(same.histories).toBeGreaterThan(tried / 3);
    // The later work has to get in the way often enough.
    expect(same.questions).toBeGreaterThan(same.histories / 4);
  });
});

describe('histories with a known answer', () => {
  const [ASHA = ''] = EMAILS;
  const order: Operation = { kind: 'placeOrder', email: ASHA, product: 1, quantity: 1 };
  const double: Operation = { kind: 'bulkSetPrice', category: 'shoes', factor: '2' };
  const halve: Operation = { kind: 'bulkSetPrice', category: 'shoes', factor: '0.5' };
  let laboratory: Laboratory<Operation, History>;

  beforeAll(async () => {
    laboratory = await Laboratory.create(() => World.create());
  });

  afterAll(async () => {
    await laboratory.close();
  });

  /** Plays a history whose first operation is the mistake. Only product 1 is a shoe. */
  async function play(
    ...operations: Operation[]
  ): Promise<Exclude<Verdict, { outcome: 'no_mistake' }>> {
    const one: History = {
      products: [
        { category: 'shoes', price: '20.00', stock: 100 },
        { category: 'hats', price: '5.00', stock: 100 },
        { category: 'hats', price: '5.00', stock: 100 },
      ],
      operations,
      mistake: 0,
    };
    const verdict = await laboratory.evaluate(one);
    if (verdict.outcome === 'no_mistake') {
      throw new Error('The mistake changed nothing');
    }
    return verdict;
  }

  const right: Judgement = { hidden: [], asked: [], questions: 0, unneeded: 0 };

  it('stock 100, 60, 50: only the difference gives 90', async () => {
    const { outcome, judgements } = await play(
      { kind: 'sell', product: 1, quantity: 40 },
      { kind: 'sell', product: 1, quantity: 10 },
    );
    expect(outcome).toBe('same');
    expect(judgements).toEqual({
      unwind: right,
      'row-conflict': { ...right, asked: ['products 1 stock'], questions: 1 },
      naive: { ...right, hidden: ['products 1 stock'] },
    });
  });

  it('an order copied the wrong price: only Unwind asks about the order', async () => {
    const { outcome, judgements } = await play(double, order);
    expect(outcome).toBe('same');
    expect(judgements.unwind).toEqual({
      ...right,
      asked: ['orders 101 unit_price'],
      questions: 1,
    });
    expect(judgements['row-conflict'].hidden).toEqual(['orders 101 unit_price']);
    expect(judgements.naive.hidden).toContain('orders 101 unit_price');
  });

  it('doubled by mistake, then halved on purpose: the old price is back, but it is wrong', async () => {
    const { outcome, judgements } = await play(double, halve);
    expect(outcome).toBe('same');
    expect(judgements.unwind).toEqual({ ...right, asked: ['products 1 price'], questions: 1 });
  });

  it('an order copied the price after it was doubled and halved', async () => {
    const { judgements } = await play(double, halve, order);
    expect(judgements.unwind).toMatchObject({
      hidden: [],
      asked: ['orders 102 unit_price', 'products 1 price'],
    });
  });

  it('an order copied the doubled price, and the order itself was then halved', async () => {
    const { judgements } = await play(double, order, {
      kind: 'discountOrders',
      email: ASHA,
      factor: '0.5',
    });
    expect(judgements.unwind.hidden).toEqual([]);
    expect(judgements.unwind.asked).toContain('orders 101 unit_price');
  });

  // The next two are limits. They show that the test notices when Unwind is wrong.

  it('limit: an order that was refused because of the mistake never comes back', async () => {
    const { outcome, judgements, warned } = await play(
      { kind: 'deleteCustomer', email: ASHA },
      order,
    );
    expect(outcome).toBe('diverged');
    expect(judgements.unwind.hidden).toContain('orders 101 unit_price');
    // At least the preview says that something was refused.
    expect(warned).toBe(true);
  });

  it('limit: a counted total typed over a counter is treated as a sale', async () => {
    const { outcome, judgements } = await play(
      { kind: 'sell', product: 1, quantity: 40 },
      { kind: 'countStock', product: 1, total: 90 },
    );
    expect(outcome).toBe('same');
    expect(judgements.unwind.hidden).toEqual(['products 1 stock']);
  });
});
