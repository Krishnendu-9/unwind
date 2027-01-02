import type { Pool, PoolClient } from 'pg';
import type { Answers } from './apply.js';
import type { Approved } from './planner/approval.js';

/** An undo that somebody asked for, and that has to be confirmed by somebody else. */
export interface UndoRequest {
  id: number;
  /** What they saw when they asked, and how they answered. */
  approved: Approved;
  answers: Answers;
  requestedBy: string;
  /** UTC, ISO 8601. */
  at: string;
}

/** The request that waits for this action, if there is one that still counts. */
export async function findUndoRequest(
  db: Pool | PoolClient,
  actionId: number,
): Promise<UndoRequest | undefined> {
  const { rows } = await db.query<{
    id: number;
    fingerprint: string;
    items: string[];
    answers: Answers;
    requestedBy: string;
    at: string;
  }>(
    `select id::int as id, fingerprint, items, answers, requested_by as "requestedBy",
            to_char(requested_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at
     from unwind.find_undo_request($1)`,
    [actionId],
  );
  const [found] = rows;
  if (!found) {
    return undefined;
  }
  const { fingerprint, items, ...rest } = found;
  return { ...rest, approved: { fingerprint, items: items.map((id) => ({ id })) } };
}

/** Asks for an undo. Replaces an earlier request for the same action. */
export async function requestUndo(
  pool: Pool,
  actionId: number,
  { fingerprint, items }: Approved,
  { answers, by }: { answers: Answers; by: string },
): Promise<void> {
  await pool.query('select unwind.request_undo($1, $2, $3, $4, $5)', [
    actionId,
    fingerprint,
    JSON.stringify(items.map(({ id }) => id)),
    JSON.stringify(answers),
    by,
  ]);
}
