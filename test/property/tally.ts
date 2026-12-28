import { createHash } from 'node:crypto';
import type { Verdict } from './evaluate.js';
import type { History, Operation } from './history.js';
import { STRATEGIES, type Strategy } from './strategies.js';

interface Totals {
  histories: number;
  /** Histories with at least one hidden error. */
  withHidden: number;
  questions: number;
  unneeded: number;
  /** Histories where everything ended up right and nobody had to be asked. */
  rightWithoutAsking: number;
}

type Outcome = 'same' | 'diverged';

const none = (): Totals => ({
  histories: 0,
  withHidden: 0,
  questions: 0,
  unneeded: 0,
  rightWithoutAsking: 0,
});

/** Adds up the verdicts of a whole run. */
export class Tally {
  tried = 0;
  noMistake = 0;
  readonly byMistake = new Map<Operation['kind'], Record<Outcome, number>>();
  /** Previews that said something was refused later, and those of them that hid an error. */
  readonly warned = {
    same: { all: 0, withHidden: 0 },
    diverged: { all: 0, withHidden: 0 },
  };
  readonly #distinct = new Set<string>();
  readonly #totals = Object.fromEntries(
    STRATEGIES.map((strategy) => [strategy, { same: none(), diverged: none() }]),
  ) as Record<Strategy, Record<Outcome, Totals>>;

  add(history: History, verdict: Verdict): void {
    this.tried += 1;
    if (verdict.outcome === 'no_mistake') {
      this.noMistake += 1;
      return;
    }
    const { outcome, judgements, warned } = verdict;
    if (warned) {
      this.warned[outcome].all += 1;
      this.warned[outcome].withHidden += judgements.unwind.hidden.length > 0 ? 1 : 0;
    }
    this.#distinct.add(createHash('sha256').update(JSON.stringify(history)).digest('hex'));
    const kind = history.operations[history.mistake]?.kind;
    if (kind) {
      const counts = this.byMistake.get(kind) ?? { same: 0, diverged: 0 };
      counts[outcome] += 1;
      this.byMistake.set(kind, counts);
    }
    for (const strategy of STRATEGIES) {
      const { hidden, asked, questions, unneeded } = judgements[strategy];
      const totals = this.#totals[strategy][outcome];
      totals.histories += 1;
      totals.withHidden += hidden.length > 0 ? 1 : 0;
      totals.questions += questions;
      totals.unneeded += unneeded;
      totals.rightWithoutAsking += hidden.length + asked.length + questions === 0 ? 1 : 0;
    }
  }

  /** Distinct histories in which the mistake changed something. */
  get distinct(): number {
    return this.#distinct.size;
  }

  totals(strategy: Strategy, outcome: Outcome): Readonly<Totals> {
    return this.#totals[strategy][outcome];
  }
}
