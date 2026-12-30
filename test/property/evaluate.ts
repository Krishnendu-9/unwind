import { judge, type Judgement } from './judge.js';
import { STRATEGIES, undoWithBaseline, undoWithUnwind, type Strategy } from './strategies.js';
import type { Script, Stage } from './stage.js';

export type Verdict =
  /** The operation chosen as the mistake was refused or changed nothing, so nothing can be undone. */
  | { outcome: 'no_mistake' }
  | {
      /**
       * same: every later operation succeeded or failed alike in both worlds.
       * diverged: the mistake decided whether some later operation succeeded.
       */
      outcome: 'same' | 'diverged';
      judgements: Record<Strategy, Judgement>;
      /** Whether Unwind's preview said that something was refused later. */
      warned: boolean;
    };

/** Two databases: one where the mistake happens and is undone, and one where it never happens. */
export class Laboratory<Operation extends { kind: string }, History extends Script<Operation>> {
  readonly #real: Stage<Operation, History>;
  readonly #ideal: Stage<Operation, History>;

  private constructor(real: Stage<Operation, History>, ideal: Stage<Operation, History>) {
    this.#real = real;
    this.#ideal = ideal;
  }

  static async create<Operation extends { kind: string }, History extends Script<Operation>>(
    build: () => Promise<Stage<Operation, History>>,
  ): Promise<Laboratory<Operation, History>> {
    return new Laboratory(await build(), await build());
  }

  async close(): Promise<void> {
    await this.#real.db.drop();
    await this.#ideal.db.drop();
  }

  async evaluate(history: History): Promise<Verdict> {
    const [real, ideal] = await Promise.all([
      this.#real.play(history, true),
      this.#ideal.play(history, false),
    ]);
    if (real.mistakeId === null) {
      return { outcome: 'no_mistake' };
    }
    const target = await this.#ideal.state();
    const judgements = {} as Record<Strategy, Judgement>;
    for (const strategy of STRATEGIES) {
      if (strategy !== 'unwind') {
        const { state, questions } = await undoWithBaseline(this.#real, real.mistakeId, strategy);
        judgements[strategy] = judge(state, target, questions);
      }
    }
    // Unwind is the only one that really changes the data, so it goes last.
    const { state, questions, warned } = await undoWithUnwind(this.#real, real.mistakeId);
    judgements.unwind = judge(state, target, questions);
    const same = real.succeeded.every(
      (succeeded, i) => i === history.mistake || succeeded === ideal.succeeded[i],
    );
    return { outcome: same ? 'same' : 'diverged', judgements, warned };
  }
}
