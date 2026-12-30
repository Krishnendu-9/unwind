import { recordRefusal, runAction } from '@unwind/core';
import type { PoolClient } from 'pg';
import type { TestDatabase } from '../support/database.js';
import { cell, type State } from './judge.js';

/** The app said no, for example because there is not enough stock. */
export class Refused extends Error {
  /** The row that caused it. Undefined if there is no such row. */
  readonly because: { table: string; pk: Record<string, number> } | undefined;

  constructor(because?: Refused['because']) {
    super('Refused');
    this.because = because;
  }
}

export interface Played {
  /** Whether each operation succeeded. Undefined for the mistake in the world without it. */
  succeeded: (boolean | undefined)[];
  /** The mistake's action, or null if it was refused, left out, or changed nothing. */
  mistakeId: number | null;
}

export interface Script<Operation> {
  operations: Operation[];
  /** Which operation is the mistake. */
  mistake: number;
}

export interface Table {
  name: string;
  /** Columns of the primary key, in the order of the alphabet. */
  key: string[];
  /** Columns under an ignore rule. Unwind promises nothing about them. */
  ignored?: string[];
}

/** One database with an app in it, used for one history after another. */
export abstract class Stage<
  Operation extends { kind: string },
  History extends Script<Operation> = Script<Operation>,
> {
  readonly db: TestDatabase;
  /** Parents before children, so that rows can be put back in this order. */
  abstract readonly tables: readonly Table[];

  constructor(db: TestDatabase) {
    this.db = db;
  }

  /** Puts the app's tables back to the first day. The log is empty already. */
  protected abstract setUp(history: History): Promise<void>;

  /** Does what one person wants to do, or throws Refused. */
  protected abstract perform(
    tx: PoolClient,
    operation: Operation,
    index: number,
    history: History,
  ): Promise<void>;

  /** Called when an operation was saved, for an app that has something to remember. */
  protected saved?(operation: Operation, index: number): void;

  /** Starts again from the history's first day, and plays it with or without the mistake. */
  async play(history: History, withMistake: boolean): Promise<Played> {
    await this.db.pool.query(
      [...this.tables]
        .reverse()
        .map(({ name }) => `delete from ${name};`)
        .join(' '),
    );
    await this.db.pool.query(`
      delete from unwind.undo_run; delete from unwind.targeted_column; delete from unwind.change;
      delete from unwind.action; delete from unwind.refused_attempt`);
    await this.setUp(history);
    const played: Played = { succeeded: [], mistakeId: null };
    for (const [i, operation] of history.operations.entries()) {
      const isMistake = i === history.mistake;
      if (isMistake && !withMistake) {
        played.succeeded.push(undefined);
        continue;
      }
      const before = isMistake ? await this.state() : undefined;
      const actionId = await this.#run(operation, i, history);
      played.succeeded.push(actionId !== null);
      if (before && !sameState(before, await this.state())) {
        played.mistakeId = actionId;
      }
    }
    return played;
  }

  /** Every value, except those under an ignore rule, which Unwind promises nothing about. */
  async state(tx: Pick<PoolClient, 'query'> = this.db.pool): Promise<State> {
    const all = this.tables.map(
      ({ name, key, ignored = [] }) =>
        `select '${name}' as name, concat_ws('/', ${key.join(', ')}) as key,
                to_jsonb(t) - '{${ignored.join(',')}}'::text[] as cells from ${name} t`,
    );
    const { rows } = await tx.query<{ table: string; key: string; column: string; value: string }>(
      `select t.name as "table", t.key, c.key as "column", c.value::text as value
       from (${all.join(' union all ')}) t cross join jsonb_each(t.cells) c`,
    );
    return new Map(rows.map(({ table, key, column, value }) => [cell(table, key, column), value]));
  }

  /** Runs one operation as one action. Returns the action's id, or null if the app refused. */
  async #run(operation: Operation, index: number, history: History): Promise<number | null> {
    try {
      const actionId = await runAction(
        this.db.pool,
        { label: `${index}: ${operation.kind}`, actor: `person ${index}` },
        async (tx) => {
          await this.perform(tx, operation, index, history);
          const { rows } = await tx.query<{ id: string }>(
            'select id from unwind.action where txid = pg_current_xact_id()',
          );
          return Number(rows[0]?.id);
        },
      );
      this.saved?.(operation, index);
      return actionId;
    } catch (error) {
      if (error instanceof Refused) {
        if (error.because) {
          await recordRefusal(this.db.pool, { ...error.because, label: operation.kind });
        }
        return null;
      }
      throw error;
    }
  }
}

function sameState(a: State, b: State): boolean {
  return a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);
}
