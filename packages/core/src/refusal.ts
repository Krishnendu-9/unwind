import type { Pool } from 'pg';

export interface NewRefusal {
  /** The row that caused the refusal, such as the customer who doesn't exist any more. */
  table: string;
  pk: Readonly<Record<string, string | number>>;
  /** What was refused, in plain words, such as "Place an order". */
  label: string;
  reason?: string;
  /** Who tried it. */
  actor?: string;
}

/**
 * Records that the app refused something. If a mistake turns out to be the cause, the preview of its
 * undo says so. Call this after the refused transaction has ended. The database user must be a
 * member of `unwind_app`.
 *
 * Long texts are shortened, and after 10,000 reports within an hour, further ones aren't kept. The
 * preview then says that some may be missing.
 */
export async function recordRefusal(
  pool: Pool,
  { table, pk, label, reason, actor }: NewRefusal,
): Promise<void> {
  await pool.query('select unwind.record_refusal($1::regclass, $2, $3, $4, $5)', [
    table,
    JSON.stringify(pk),
    label,
    reason ?? null,
    actor ?? null,
  ]);
}
