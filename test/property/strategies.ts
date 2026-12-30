import { apply, plan } from '@unwind/core';
import pg from 'pg';
import type { Question, State } from './judge.js';
import type { Stage } from './stage.js';

/** Any app that can play a history. */
export type AnyStage = Pick<Stage<{ kind: string }>, 'db' | 'state' | 'tables'>;

export interface Undone {
  state: State;
  questions: Question[];
}

export const STRATEGIES = ['unwind', 'row-conflict', 'naive'] as const;
export type Strategy = (typeof STRATEGIES)[number];

/** Undoes the mistake with Unwind, giving every question its default answer. */
export async function undoWithUnwind(
  world: AnyStage,
  actionId: number,
): Promise<Undone & { warned: boolean }> {
  const preview = await plan(world.db.pool, actionId);
  const result = await apply(world.db.pool, actionId, preview, { actor: 'support' });
  if (result.status !== 'applied' && result.status !== 'unchanged') {
    throw new Error(`Unwind did not finish: ${JSON.stringify(result)}`);
  }
  const questions = preview.items.flatMap((item): Question[] =>
    // Notes and warnings don't count as asking.
    item.kind === 'ask'
      ? [
          {
            ...rowOf(item),
            ...(item.column === undefined ? {} : { column: item.column }),
          },
        ]
      : [],
  );
  const warned = preview.warnings.some(({ kind }) => kind === 'refused');
  return { state: await world.state(), questions, warned };
}

interface Change {
  table: string;
  pk: string;
  op: 'I' | 'U' | 'D';
  old_row: string | null;
  changed_cols: string[] | null;
  touched_later: boolean;
}

/**
 * The simpler tools that Unwind is compared with. Both write the old values back, column by column.
 * `row-conflict` first leaves out every row that any later action touched, and reports it instead.
 * Rolled back afterwards, so that each strategy starts from the same data.
 */
export async function undoWithBaseline(
  world: AnyStage,
  actionId: number,
  strategy: Exclude<Strategy, 'unwind'>,
): Promise<Undone> {
  const tx = await world.db.pool.connect();
  try {
    await tx.query('begin');
    const { rows: changes } = await tx.query<Change>(
      `select table_name as "table", pk::text as pk, op, old_row::text as old_row, changed_cols,
              exists (select from unwind.change l where l.table_name = c.table_name
                and l.pk = c.pk and l.action_id > c.action_id) as touched_later
       from unwind.change c where action_id = $1`,
      [actionId],
    );
    // Puts parents back before children, so that the baselines don't fail for a trivial reason.
    const order = world.tables.map(({ name }) => `public.${name}`);
    const inWorkingOrder = (a: Change, b: Change): number =>
      order.indexOf(a.table) - order.indexOf(b.table);
    const isLeftAlone = (change: Change): boolean =>
      strategy === 'row-conflict' && change.touched_later;
    const questions = changes.filter(isLeftAlone).map(rowOf);
    await tx.query('savepoint before_undo');
    try {
      for (const change of changes.filter((c) => !isLeftAlone(c)).sort(inWorkingOrder)) {
        await tx.query(reversal(change), [change.pk, change.old_row]);
      }
    } catch (error) {
      if (!(error instanceof pg.DatabaseError)) {
        throw error;
      }
      // The database refused, so nothing is undone and the person hears about all of it.
      await tx.query('rollback to savepoint before_undo');
      return { state: await world.state(tx), questions: changes.map(rowOf) };
    }
    return { state: await world.state(tx), questions };
  } finally {
    await tx.query('rollback');
    tx.release();
  }
}

function rowOf({ table, pk }: { table: string; pk: string }): { table: string; id: string } {
  const key = JSON.parse(pk) as Record<string, number>;
  const values = Object.keys(key)
    .sort()
    .map((name) => key[name]);
  return { table: table.replace('public.', ''), id: values.join('/') };
}

/** Table names come from the catalog, already quoted. Column names are quoted here. */
function reversal({ table, pk, op, changed_cols: columns }: Change): string {
  const sameRow = Object.keys(JSON.parse(pk) as object)
    .map(pg.escapeIdentifier)
    .map((name) => `t.${name} = k.${name}`)
    .join(' and ');
  const wanted = `jsonb_populate_record(null::${table}, $1::jsonb) k, jsonb_populate_record(null::${table}, $2::jsonb) old`;
  switch (op) {
    case 'I':
      return `delete from ${table} t using ${wanted} where ${sameRow}`;
    case 'D':
      return `insert into ${table} overriding system value select old.* from ${wanted}`;
    case 'U': {
      const sets = (columns ?? []).map((name) => {
        const column = pg.escapeIdentifier(name);
        return `${column} = old.${column}`;
      });
      return `update ${table} t set ${sets.join(', ')} from ${wanted} where ${sameRow}`;
    }
  }
}
