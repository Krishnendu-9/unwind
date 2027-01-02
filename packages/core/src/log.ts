import type { Pool, PoolClient } from 'pg';
import { isSeen, type Access } from './loader/access.js';
import { ActionNotFoundError, type ReadLimits } from './loader/limits.js';
import {
  areRefusalsMissing,
  loadChanges,
  loadErasures,
  loadRefusals,
} from './loader/log-entries.js';
import { foldChanges, netChangedColumns } from './planner/fold.js';
import { groupBy, showKey } from './planner/describe.js';
import { formatTime, toText, type RenderOptions } from './planner/render.js';
import type { ActionInfo, Refusal } from './planner/snapshot.js';
import type { Cells, JsonText } from './planner/values.js';
import { count, plain, REFUSALS_MISSING, showValue } from './planner/words.js';
import { inTransaction, type TimeLimits } from './transaction.js';

export interface ActionSummary extends ActionInfo {
  /**
   * The database user that was connected. The app says who the actor was, but it can't choose this.
   * Null for actions from before Unwind recorded it.
   */
  dbUser: string | null;
  /** How many rows were inserted, updated and deleted in each table. */
  changes: { table: string; op: 'I' | 'U' | 'D'; rows: number }[];
  /** The action that this one undid. */
  undoes: number | null;
  /** The undo of this action, then the undo of that undo, and so on. Empty if never undone. */
  undoneBy: number[];
}

export interface ActionFilter {
  /** Only actions younger than this PostgreSQL interval, such as `3 hours`. */
  since?: string;
  actor?: string;
  /** Only actions with a lower id than this. */
  before?: number;
  /** 20 unless given. */
  limit?: number;
}

/** Lists what was done to tracked tables, newest first. */
export async function listActions(
  pool: Pool,
  { since, actor, before, limit = 20 }: ActionFilter = {},
  { tables, ...limits }: TimeLimits & Access = {},
): Promise<ActionSummary[]> {
  return inTransaction(
    pool,
    (tx) =>
      loadSummaries(
        tx,
        `($1::interval is null or created_at >= now() - $1::interval)
         and ($2::text is null or actor = $2)
         and ($3::bigint is null or id < $3)
         and ${isSeen('action.id', '$5')} order by id desc limit $4`,
        [since ?? null, actor ?? null, before ?? null, limit, tables ?? null],
      ),
    'isolation level repeatable read read only',
    limits,
  );
}

export interface ActionPage {
  actions: ActionSummary[];
  /** Give this as `before` to go on from there. Null if there is nothing older. */
  next: number | null;
}

/**
 * How many actions are looked through for one page if some of them stay hidden. Without this, an
 * account that may see almost none would have the whole log read.
 */
const LOOK_BACK = 20_000;

/** Like `listActions`, for somebody who turns the pages. A page can be empty and not be the last. */
export async function listActionPage(
  pool: Pool,
  { actor, before, limit = 20 }: Omit<ActionFilter, 'since'>,
  { tables, ...limits }: TimeLimits & Access = {},
): Promise<ActionPage> {
  return inTransaction(
    pool,
    async (tx) => {
      const { rows } = await tx.query<{ first: number; last: number }>(
        `select coalesce(min(id), 0)::int as first, coalesce(max(id), 0)::int as last
         from unwind.action`,
      );
      const { first = 0, last = 0 } = rows[0] ?? {};
      const newest = Math.min(before ?? Infinity, last + 1);
      const from = tables ? Math.max(first, newest - LOOK_BACK) : first;
      const found = await loadSummaries(
        tx,
        `($1::text is null or actor = $1) and id >= $2 and id < $3
         and ${isSeen('action.id', '$5')} order by id desc limit $4`,
        // One more, to know whether there are others.
        [actor ?? null, from, newest, limit + 1, tables ?? null],
      );
      const actions = found.slice(0, limit);
      const end = found.length > limit ? (actions.at(-1)?.id ?? null) : null;
      return { actions, next: end ?? (from > first ? from : null) };
    },
    'isolation level repeatable read read only',
    limits,
  );
}

export interface ChangedRow {
  table: string;
  op: 'I' | 'U' | 'D';
  /** The key before the action. */
  pk: JsonText;
  before: Cells | null;
  after: Cells | null;
  /** Columns whose value is different after the action. Only for updates. */
  changed: string[];
  /** Columns whose value isn't in the log. */
  unrecorded: readonly string[];
}

export interface ActionDetail extends ActionSummary {
  /** The overall change to each row, even if the action changed it several times. */
  rows: ChangedRow[];
  /** Changes that were removed from the log by `forget`. */
  erased: { table: string; changes: number }[];
  /** What was refused because of its rows while the action was in effect. */
  refusals: Refusal[];
  /** Whether so many were reported in that time that some weren't kept. */
  refusalsMissing: boolean;
}

export async function getAction(
  pool: Pool,
  actionId: number,
  limits: ReadLimits = {},
): Promise<ActionDetail> {
  return inTransaction(
    pool,
    async (tx) => {
      const [summary] = await loadSummaries(tx, `id = $1 and ${isSeen('action.id', '$2')}`, [
        actionId,
        limits.tables ?? null,
      ]);
      if (!summary) {
        throw new ActionNotFoundError(actionId);
      }
      const folded = foldChanges(await loadChanges(tx, actionId, limits));
      const rows = folded.map((row): ChangedRow => {
        const { table, pk, before, after, unrecorded } = row;
        const op = !before ? 'I' : !after ? 'D' : 'U';
        const changed = op === 'U' ? [...netChangedColumns(row), ...row.unrecordedChanges] : [];
        return { table, op, pk, before, after, changed, unrecorded };
      });
      const erased = (await loadErasures(tx, actionId))
        .filter(({ own }) => own)
        .map(({ table, changes }) => ({ table, changes }));
      const { undoneBy } = summary;
      // After an even number of undos the action is in effect again.
      const until = undoneBy.length % 2 === 1 ? undoneBy.at(-1) : undefined;
      const refusals = await loadRefusals(
        tx,
        actionId,
        folded.flatMap(({ table, pk, currentPk }) => [
          { table, pk },
          { table, pk: currentPk },
        ]),
        until,
      );
      const refusalsMissing = await areRefusalsMissing(tx, actionId, until);
      return { ...summary, rows, erased, refusals, refusalsMissing };
    },
    'isolation level repeatable read read only',
    limits,
  );
}

/** `chosen` is fixed SQL from this file. Values are always parameters. */
async function loadSummaries(
  tx: PoolClient,
  chosen: string,
  values: unknown[],
): Promise<ActionSummary[]> {
  const { rows } = await tx.query<ActionSummary>(
    `select unwind_action.id::int as id, unwind_action.label, unwind_action.actor,
            unwind_action.source, unwind_action.db_user as "dbUser",
            unwind_action.undoes_action_id::int as undoes,
            to_char(unwind_action.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at,
            (select coalesce(jsonb_agg(c order by c."table", c.op), '[]') from (
               select table_name as "table", op, count(distinct pk) as rows
               from unwind.change where action_id = unwind_action.id group by 1, 2) c) as changes,
            (with recursive chain (id, n) as (
               select undo_action_id, 1 from unwind.undo_run
               where target_action_id = unwind_action.id and status = 'applied'
               union all
               select r.undo_action_id, c.n + 1 from chain c
               join unwind.undo_run r on r.target_action_id = c.id and r.status = 'applied'
             ) select coalesce(jsonb_agg(id order by n), '[]') from chain) as "undoneBy"
     from (select * from unwind.action where ${chosen}) unwind_action
     order by unwind_action.id desc`,
    values,
  );
  return rows;
}

const OPERATIONS = { I: 'added', U: 'changed', D: 'deleted' } as const;
const ROWS_SHOWN = 10;
const VALUE_LENGTH = 60;

/** Writes a list of actions as text, one block for each. */
export function renderActions(
  actions: readonly ActionSummary[],
  { timeZone }: Pick<RenderOptions, 'timeZone'> = {},
): string {
  if (actions.length === 0) {
    return 'No actions found.\n';
  }
  return actions
    .map((action) => {
      const { changes, undone } = describeAction(action);
      return toText([
        `${action.id}  ${formatTime(action.at, timeZone)}  ${action.actor ?? 'unknown'}  ${action.label ?? '(no description)'}`,
        `    ${[changes, ...(undone === null ? [] : [undone])].join('. ')}`,
      ]);
    })
    .join('');
}

/** Says what an action changed, and whether it was undone. */
export function describeAction({ changes, undoneBy }: ActionSummary): {
  changes: string;
  undone: string | null;
} {
  const parts = changes.map(({ table, op, rows }) => `${count(rows, table)} ${OPERATIONS[op]}`);
  const [first, ...others] = undoneBy;
  const later = others.map(
    (id, n) => `, then ${n % 2 === 0 ? 'brought back' : 'undone again'} by action ${id}`,
  );
  return {
    changes: parts.join(', ') || 'no changes left in the log',
    undone: first === undefined ? null : `Undone by action ${first}${later.join('')}.`,
  };
}

/** Writes what one action changed as text. */
export function renderAction(action: ActionDetail, options: RenderOptions = {}): string {
  const { undone } = describeAction(action);
  const lines = [
    `Action ${action.id}: ${action.label ?? 'no description'}`,
    `Made by ${action.actor ?? 'someone unknown'}, ${formatTime(action.at, options.timeZone)}.`,
    ...(action.dbUser === null ? [] : [`Database user: ${action.dbUser}.`]),
    ...(undone === null ? [] : [undone]),
  ];
  const kindOf = ({ op, changed }: ChangedRow): string =>
    op === 'U' && changed.length === 0 ? 'saved without a change' : OPERATIONS[op];
  for (const group of groupBy(action.rows, (row) => [row.table, kindOf(row)])) {
    const [first] = group;
    if (!first) {
      continue;
    }
    lines.push('', `${count(group.length, first.table)} ${kindOf(first)}`);
    const shown = options.expand ? group : group.slice(0, ROWS_SHOWN);
    for (const row of shown) {
      lines.push(`  - ${describeRow(row, options.expand ?? false)}`);
    }
    if (group.length > shown.length) {
      lines.push(`  - and ${group.length - shown.length} more`);
    }
  }
  if (action.rows.length === 0 && action.erased.length === 0) {
    lines.push('', 'It changed nothing overall.');
  }
  if (action.erased.length > 0) {
    lines.push('');
  }
  for (const { table, changes } of action.erased) {
    lines.push(
      `ℹ️  ${changes} ${changes === 1 ? 'change' : 'changes'} to ${table} ${changes === 1 ? 'was' : 'were'} erased from the log`,
    );
  }
  if (action.refusals.length > 0) {
    lines.push('', 'Refused later because of the same rows, perhaps because of this action:');
    const shown = options.expand ? action.refusals : action.refusals.slice(0, ROWS_SHOWN);
    for (const { at, actor, label, reason } of shown) {
      lines.push(
        `  - ${formatTime(at, options.timeZone)}  ${actor ?? 'unknown'}: ${label ?? 'no description'}${reason === null ? '' : ` (${reason})`}`,
      );
    }
    if (action.refusals.length > shown.length) {
      lines.push(`  - and ${action.refusals.length - shown.length} more`);
    }
  }
  if (action.refusalsMissing) {
    lines.push('', REFUSALS_MISSING);
  }
  return toText(lines);
}

function describeRow(
  { pk, before, after, changed, unrecorded }: ChangedRow,
  whole: boolean,
): string {
  const missing = '(not in the log)';
  const show = (cells: Cells | null, name: string): string => {
    const text = showValue(cells?.[name] ?? 'null');
    const letters = Array.from(text);
    return whole || letters.length <= VALUE_LENGTH
      ? text
      : `${letters.slice(0, VALUE_LENGTH).join('')}…`;
  };
  const key = Object.keys(JSON.parse(pk) as object);
  const cells =
    before && after
      ? changed.map((name) =>
          unrecorded.includes(name)
            ? `${plain(name)} changed ${missing}`
            : `${plain(name)} ${show(before, name)} → ${show(after, name)}`,
        )
      : [
          ...Object.keys(before ?? after ?? {})
            .filter((name) => !key.includes(name))
            .map((name) => `${plain(name)} ${show(before ?? after, name)}`),
          ...unrecorded.map((name) => `${plain(name)} ${missing}`),
        ];
  return [showKey(pk), cells.join(', ')].filter(Boolean).join(': ');
}
