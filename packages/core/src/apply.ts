import { setTimeout as sleep } from 'node:timers/promises';
import pg, { type Pool, type PoolClient } from 'pg';
import { loadSnapshot } from './loader.js';
import { sameColumns } from './loader/rows.js';
import type { Access } from './loader/access.js';
import { UntrustedCodeError, type ReadLimits } from './loader/limits.js';
import { asLockedOut, LockedOutError, Patience } from './patience.js';
import { compareWithApproved, type Approved } from './planner/approval.js';
import { InvalidAnswersError } from './planner/conflicts.js';
import type { Answer, AskItem, Plan, WriteItem } from './planner/plan-types.js';
import { findLateCopies, writesToApply, type LateCopy } from './planner/plan.js';
import { cellKey, rowKey, type Snapshot } from './planner/snapshot.js';
import type { JsonText } from './planner/values.js';
import { findUndoRequest, type UndoRequest } from './second-person.js';
import { inTransaction } from './transaction.js';
import { carryOut, UnexpectedResultError, verify } from './write.js';

/** Rows locked by one statement. Small, so that a large undo gets a fresh time limit now and then. */
const LOCK_BATCH = 500;

/** Answers by group id or item id. An answer for an item wins over the one for its group. */
export type Answers = Readonly<Record<string, Answer>>;

export interface ApplyOptions extends Pick<ReadLimits, 'maxRows' | 'tables'> {
  /** Who is undoing the action. */
  actor?: string;
  answers?: Answers;
  /** How long to keep trying while someone else has locked a row. */
  lockTimeoutMs?: number;
  /** How long any one statement may take. */
  statementTimeoutMs?: number;
  /** An undo that writes to more rows than this isn't carried out, unless it confirms a request. */
  maxRowsWritten?: number;
  /**
   * What somebody else asked for, and `actor` confirms by this undo. It is only used up if the undo
   * succeeds. If it no longer counts, `maxRowsWritten` does.
   */
  confirms?: UndoRequest;
}

export type ApplyResult =
  | {
      status: 'applied';
      undoActionId: number;
      runId: number;
      /** Who asked for it, if it needed a second person. */
      askedBy: string | null;
      plan: Plan;
      written: WriteItem[];
      /** Questions that were answered with `keep`, or not answered. */
      kept: AskItem[];
      /** Rows that were changed by app triggers while the undo ran, by table. */
      sideEffects: { table: string; rows: number }[];
      /** Rows that copied the value after the preview. Nobody decided about them, so they stay. */
      lateCopies: LateCopy[];
      /** Why it isn't known whether there are more of them, in the database's words. Null if it is. */
      lateCheckFailed: string | null;
    }
  /** There was nothing to write. */
  | { status: 'unchanged'; plan: Plan }
  /** Something that matters changed after the preview. Nothing was written. */
  | { status: 'stale'; plan: Plan }
  | { status: 'already_undone'; plan: Plan }
  /** It would write to more rows than `maxRowsWritten`. Nothing was written. */
  | { status: 'needs_second_person'; rows: number; plan: Plan }
  /** The database refused the undo. Nothing was written. */
  | { status: 'failed'; reason: string; plan: Plan };

type Outcome =
  | Exclude<ApplyResult, { status: 'applied' | 'failed' }>
  | (Omit<Extract<ApplyResult, { status: 'applied' }>, 'lateCopies' | 'lateCheckFailed'> & {
      newCopies: LateCopy[];
    });

/**
 * Carries out an undo that a person approved. It locks the rows, plans again, and only goes ahead
 * if every decision is still the same as in the approved plan. Either all of it happens or none.
 * Copies that were made after the preview are left alone and listed in the result.
 *
 * If a row stays locked, the undo lets go of everything and starts again, until its time is up.
 */
export async function apply(
  pool: Pool,
  actionId: number,
  approved: Approved,
  options: ApplyOptions = {},
): Promise<ApplyResult> {
  const deadline = performance.now() + (options.lockTimeoutMs ?? 5_000);
  let outcome: Outcome | undefined;
  while (!outcome) {
    try {
      outcome = await inTransaction(
        pool,
        (tx) => attempt(tx, actionId, approved, options, deadline),
        // Named here because the database's default may be different. In a stricter level, the
        // second look after locking would still see the data from before.
        'isolation level read committed',
      );
    } catch (thrown) {
      const error = asLockedOut(thrown);
      if (error instanceof LockedOutError && performance.now() < deadline) {
        // Whoever was waiting for the undo goes first.
        await sleep(20 + Math.random() * 30);
        continue;
      }
      if (
        !(error instanceof LockedOutError) &&
        !(error instanceof pg.DatabaseError) &&
        !(error instanceof UnexpectedResultError)
      ) {
        throw error;
      }
      return explainFailure(pool, actionId, approved, options, error);
    }
  }
  if (outcome.status === 'stale') {
    await recordAttempt(pool, actionId, 'stale', outcome.plan, options);
  }
  if (outcome.status !== 'applied') {
    return outcome;
  }
  // By now the undo has happened, so whatever goes wrong here mustn't look like it failed. That is
  // also why there is no limit on rows.
  let later: LateCopy[] = [];
  let lateCheckFailed: string | null = null;
  try {
    later = await inTransaction(
      pool,
      async (tx) => findLateCopies(await loadSnapshot(tx, actionId, seenBy(options))),
      'isolation level repeatable read read only',
    );
  } catch (error) {
    lateCheckFailed = error instanceof Error ? error.message : String(error);
  }
  const { newCopies, ...applied } = outcome;
  const lateCopies = new Map(
    [...newCopies, ...later].map((copy) => [cellKey(copy.table, copy.pk, copy.column), copy]),
  );
  return { ...applied, lateCopies: [...lateCopies.values()], lateCheckFailed };
}

/** What still counts where there is no limit on rows. */
function seenBy({ tables }: ApplyOptions): Access {
  return tables ? { tables } : {};
}

async function attempt(
  tx: PoolClient,
  actionId: number,
  approved: Approved,
  options: ApplyOptions,
  deadline: number,
): Promise<Outcome> {
  const { answers = {}, actor, statementTimeoutMs = 60_000, maxRowsWritten = Infinity } = options;
  const began = performance.now();
  await tx.query(`select set_config('statement_timeout', $1, true)`, [String(statementTimeoutMs)]);
  const before = compareWithApproved(await loadSnapshot(tx, actionId, options), approved);
  if (before.snapshot.undone.chain.length > 0) {
    return { status: 'already_undone', plan: before.plan };
  }
  if (!before.approved) {
    return { status: 'stale', plan: before.plan };
  }
  const restored = chooseRestored(before.plan, answers);

  // From here on nobody else can change these rows. Something may have changed just before the
  // locks were granted, so everything is read and decided again.
  const patience = await Patience.start(tx, { began, deadline, statementTimeoutMs });
  await lockRows(patience, before.plan, before.snapshot);
  await patience.beforeWriting();
  const now = compareWithApproved(await loadSnapshot(tx, actionId, options), approved);
  const { snapshot, plan: current, newCopies } = now;
  if (snapshot.undone.chain.length > 0) {
    return { status: 'already_undone', plan: current };
  }
  if (!now.approved) {
    return { status: 'stale', plan: current };
  }

  const { writes, deferConstraints } = writesToApply(snapshot, restored);
  if (writes.length === 0) {
    return { status: 'unchanged', plan: current };
  }
  // Each value is a write of its own, and a row can have several.
  const rowsWritten = new Set(writes.map(({ table, pk }) => rowKey(table, pk))).size;
  const { confirms } = options;
  // Looked up again, because it may have been replaced or used since the caller read it.
  const request =
    confirms && (await findUndoRequest(tx, actionId))?.id === confirms.id ? confirms : undefined;
  if (!request && rowsWritten > maxRowsWritten) {
    return { status: 'needs_second_person', rows: rowsWritten, plan: current };
  }
  // Reading ran none of it, but writing would.
  const written = [...new Set(writes.map(({ table }) => table))];
  const foreign = written.flatMap((table) => snapshot.tables[table]?.foreignCode ?? []);
  if (foreign.length > 0) {
    throw new UntrustedCodeError(foreign);
  }
  const code = await readForeignCode(tx, written);
  const { label } = current.action;
  await tx.query(
    `select set_config('unwind.label', $1, true), set_config('unwind.actor', $2, true),
            set_config('unwind.source', 'unwind', true)`,
    [`Undo of action ${actionId}${label === null ? '' : `: ${label}`}`, actor ?? ''],
  );
  if (deferConstraints) {
    await tx.query('set constraints all deferred');
  }
  await carryOut(tx, writes, snapshot.tables, () => patience.beforeWriting());
  // Runs every check and trigger that was waiting for the commit, so that they are verified too.
  await patience.beforeWriting();
  await tx.query('set constraints all immediate');
  await verify(tx, writes, snapshot);
  await assertSameCode(tx, written, code);

  await patience.beforeWriting();
  const { rows } = await tx.query<{ run_id: string; undo_action_id: string }>(
    'select run_id, undo_action_id from unwind.finish_undo($1, $2, $3, $4, $5)',
    [
      actionId,
      JSON.stringify(current),
      JSON.stringify(answers),
      actor ?? null,
      request?.id ?? null,
    ],
  );
  const undoActionId = Number(rows[0]?.undo_action_id);
  return {
    status: 'applied',
    undoActionId,
    runId: Number(rows[0]?.run_id),
    askedBy: request?.requestedBy ?? null,
    plan: current,
    written: writes,
    kept: current.items.filter(
      (item): item is AskItem => item.kind === 'ask' && !restored.has(item.id),
    ),
    sideEffects: await findSideEffects(tx, undoActionId, writes),
    newCopies,
  };
}

interface CodeVersion {
  name: string;
  owner: string;
  trusted: boolean;
  version: string;
}

/** Fully qualified, because code that just ran could have changed where names are looked up. */
async function readForeignCode(tx: PoolClient, tables: readonly string[]): Promise<CodeVersion[]> {
  const { rows } = await tx.query<CodeVersion>(
    'select name, owner, trusted, version from unwind.foreign_code_now($1::pg_catalog.text[])',
    [tables],
  );
  return rows;
}

/**
 * Functions can be replaced and triggers added while the undo runs. If that happened, or if an app
 * trigger changed a table with code that nobody approved, everything is rolled back.
 */
async function assertSameCode(
  tx: PoolClient,
  tables: readonly string[],
  before: readonly CodeVersion[],
): Promise<void> {
  const after = new Map((await readForeignCode(tx, tables)).map((code) => [code.name, code]));
  const untrusted = [...after.values()].find(({ trusted }) => !trusted);
  const replaced = before.find(({ name, version }) => after.get(name)?.version !== version);
  const problem = untrusted ?? replaced;
  if (problem) {
    throw new UnexpectedResultError(
      `Code of ${problem.owner} that ${untrusted ? 'nobody has approved' : 'was changed at the same moment'} may have run: ${problem.name}. See: unwind trust`,
    );
  }
}

/** Checks the answers against the plan and returns the ids of the items to restore. */
function chooseRestored(plan: Plan, answers: Answers): Set<string> {
  const asks = plan.items.filter((item): item is AskItem => item.kind === 'ask');
  const known = new Set([...plan.groups, ...asks].map(({ id }) => id));
  for (const [id, answer] of Object.entries(answers)) {
    if (!known.has(id)) {
      throw new InvalidAnswersError(`This plan has no question ${id}`);
    }
    // Answers can come from a file, so the type alone doesn't prove anything.
    if (!['keep', 'restore'].includes(answer)) {
      throw new InvalidAnswersError(`The answer to ${id} must be keep or restore`);
    }
  }
  const restored = new Set<string>();
  for (const { id, groupId, write } of asks) {
    if ((answers[id] ?? answers[groupId] ?? 'keep') === 'restore') {
      if (!write) {
        throw new InvalidAnswersError(`${id} can't be restored. The only possible answer is keep`);
      }
      restored.add(id);
    }
  }
  return restored;
}

/**
 * Locks every row the plan mentions, in one fixed order, so that two undos can't deadlock.
 *
 * Rows that others copy from, and rows that may be deleted, get the strongest lock. It waits for
 * new rows that point at them and are still being saved, so the second plan sees those rows.
 * PostgreSQL takes the same lock when a unique value changes. Taking it at the start means that the
 * undo never has to wait for a stronger lock on a row that it already holds.
 */
async function lockRows(
  patience: Patience,
  plan: Plan,
  { rules, tables }: Snapshot,
): Promise<void> {
  const byTable = new Map<string, Map<string, JsonText>>();
  const strong = new Set(rules.flatMap(({ sourceTable }) => sourceTable ?? []));
  for (const item of plan.items) {
    const keys = byTable.get(item.table) ?? new Map<string, JsonText>();
    byTable.set(item.table, keys.set(rowKey(item.table, item.pk), item.pk));
    const write = item.kind === 'ask' ? item.write : item.kind === 'note' ? null : item;
    const facts = tables[item.table];
    if (
      write?.kind === 'delete_row' ||
      (write?.kind === 'restore_value' &&
        facts &&
        [facts.pk, ...facts.uniques.map(({ columns }) => columns)].some((columns) =>
          columns.includes(write.column),
        ))
    ) {
      strong.add(item.table);
    }
  }
  for (const table of [...byTable.keys()].sort()) {
    const facts = tables[table];
    if (!facts || facts.schemaVersion === null) {
      continue;
    }
    const keys = byTable.get(table) ?? new Map<string, JsonText>();
    const pks = [...keys].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, pk]) => pk);
    for (let start = 0; start < pks.length; start += LOCK_BATCH) {
      await patience.lock(
        `select 1 from unnest($1::text[]) with ordinality wanted (pk, n)
         cross join lateral jsonb_populate_record(null::${table}, wanted.pk::jsonb) "unwind key"
         join ${table} "unwind row" on ${sameColumns(facts.pk, false)}
         order by wanted.n
         for ${strong.has(table) ? 'update' : 'no key update'} of "unwind row"`,
        [pks.slice(start, start + LOCK_BATCH)],
      );
    }
  }
}

async function findSideEffects(
  tx: PoolClient,
  undoActionId: number,
  writes: readonly WriteItem[],
): Promise<{ table: string; rows: number }[]> {
  const { rows } = await tx.query<{ table: string; pk: JsonText }>(
    `select distinct table_name as "table", pk::text as pk from unwind.change
     where action_id = $1 order by 1, 2`,
    [undoActionId],
  );
  const own = new Set(writes.map(({ table, pk }) => rowKey(table, pk)));
  const counts = new Map<string, number>();
  for (const { table, pk } of rows) {
    if (!own.has(rowKey(table, pk))) {
      counts.set(table, (counts.get(table) ?? 0) + 1);
    }
  }
  return [...counts].map(([table, count]) => ({ table, rows: count }));
}

/** Works out why the database refused. By now everything has been rolled back. */
async function explainFailure(
  pool: Pool,
  actionId: number,
  approved: Approved,
  options: ApplyOptions,
  error: Error,
): Promise<ApplyResult> {
  const now = await inTransaction(
    pool,
    async (tx) => compareWithApproved(await loadSnapshot(tx, actionId, seenBy(options)), approved),
    'isolation level repeatable read read only',
  );
  const { plan: current } = now;
  if (now.snapshot.undone.chain.length > 0) {
    return { status: 'already_undone', plan: current };
  }
  // A row that didn't exist couldn't be locked. If someone created it meanwhile, the plan differs.
  if (!now.approved) {
    await recordAttempt(pool, actionId, 'stale', current, options);
    return { status: 'stale', plan: current };
  }
  await recordAttempt(pool, actionId, 'failed', current, options);
  return { status: 'failed', reason: error.message, plan: current };
}

async function recordAttempt(
  pool: Pool,
  actionId: number,
  status: 'stale' | 'failed',
  current: Plan,
  { answers = {}, actor }: ApplyOptions,
): Promise<void> {
  await pool.query('select unwind.record_attempt($1, $2, $3, $4, $5)', [
    actionId,
    status,
    JSON.stringify(current),
    JSON.stringify(answers),
    actor ?? null,
  ]);
}
