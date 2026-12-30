import pg, { type PoolClient } from 'pg';

/** Thrown when someone else kept a row locked for too long. Trying again may work. */
export class LockedOutError extends Error {
  constructor() {
    super('Someone else is changing the same rows. Nothing was changed, so you can try again.');
    this.name = 'LockedOutError';
  }
}

/** SQLSTATE codes that mean someone else changed or locked something at the same moment. */
const LOCK_NOT_AVAILABLE = '55P03';
const DEADLOCK = '40P01';
const QUERY_CANCELED = '57014';

/** With less time left than this, only rows that are free are taken. */
const SHORTEST_WAIT_MS = 100;

/**
 * Limits how long an undo waits for others while others may be waiting for the undo.
 *
 * If transactions wait for each other in a circle, PostgreSQL cancels one of them. It checks each one
 * once, when it has waited for deadlock_timeout, so the app's work could be the one that is cancelled.
 * The undo therefore asks before every wait how long the others have been waiting, and stops before it
 * is anyone's turn to be checked. It asks about everyone, because someone who waits for another
 * customer now can be waiting for the undo in the end.
 *
 * Below that limit it waits about as long as it would take to start again. Everyone who needs its
 * rows is waiting too, and if two transactions block each other, more patience doesn't help.
 */
export class Patience {
  readonly #tx: PoolClient;
  readonly #statementTimeoutMs: number;
  readonly #deadline: number;
  readonly #waitMs: number;
  /** All waits for the undo's own rows have to end by then. */
  readonly #until: number;

  private constructor(
    tx: PoolClient,
    { deadline, statementTimeoutMs }: { deadline: number; statementTimeoutMs: number },
    waitMs: number,
  ) {
    this.#tx = tx;
    this.#statementTimeoutMs = statementTimeoutMs;
    this.#deadline = deadline;
    this.#waitMs = waitMs;
    this.#until = Math.min(deadline, performance.now() + waitMs);
  }

  /** Starts the clock. Call this before the first lock is taken. `began` is when this try began. */
  static async start(
    tx: PoolClient,
    { began, ...limits }: { began: number; deadline: number; statementTimeoutMs: number },
  ): Promise<Patience> {
    const { rows } = await tx.query<{ ms: number }>(
      `select setting::int as ms from pg_settings where name = 'deadlock_timeout'`,
    );
    const deadlockMs = rows[0]?.ms ?? 1_000;
    const readingMs = performance.now() - began;
    return new Patience(
      tx,
      limits,
      Math.min(Math.max(readingMs, 0.2 * deadlockMs), 0.8 * deadlockMs),
    );
  }

  /** Runs a statement that takes locks. All its waits together have to fit into the time left. */
  async lock(sql: string, values: unknown[]): Promise<void> {
    const limited = await this.#limit(this.#until - performance.now(), true);
    try {
      await this.#tx.query(sql, values);
    } catch (error) {
      // Only the limit above is this short, so it was the waiting that took too long.
      throw limited && error instanceof pg.DatabaseError && error.code === QUERY_CANCELED
        ? new LockedOutError()
        : error;
    }
  }

  /**
   * Call this when all rows are locked, and again before each statement that writes. Writing may take
   * long, but there is little left to wait for.
   */
  async beforeWriting(): Promise<void> {
    await this.#limit(Math.min(this.#waitMs, this.#deadline - performance.now()), false);
  }

  /**
   * Sets how long the next statement may wait: at most `wantedMs`, and less if someone has already
   * waited for a while. Whoever has waited for clearly longer than deadlock_timeout was checked
   * before. Returns whether the whole statement has to end by then too.
   */
  async #limit(wantedMs: number, wholeStatement: boolean): Promise<boolean> {
    const { rows } = await this.#tx.query<{ limited: boolean }>(
      `select set_config('lock_timeout', m.ms::text, true),
              set_config('statement_timeout', case when m.limited then m.ms else $3 end::text, true),
              m.limited
       from (select setting::int as ms from pg_settings where name = 'deadlock_timeout') d
       cross join lateral (
         select least($1::float8, 0.8 * d.ms - coalesce(max(w.ms), 0)) as ms
         from (
           select extract(epoch from clock_timestamp() - waitstart) * 1000 as ms
           from pg_locks where not granted
         ) w
         where w.ms < 1.2 * d.ms
       ) l
       cross join lateral (
         select case when l.ms < $2 then 1 else floor(l.ms)::int end as ms,
                l.ms >= $2 and $4 as limited
       ) m`,
      [wantedMs, SHORTEST_WAIT_MS, this.#statementTimeoutMs, wholeStatement],
    );
    return rows[0]?.limited ?? false;
  }
}

/** Turns PostgreSQL's ways of saying "someone else has it" into one error. */
export function asLockedOut(error: unknown): unknown {
  return error instanceof pg.DatabaseError &&
    (error.code === LOCK_NOT_AVAILABLE || error.code === DEADLOCK)
    ? new LockedOutError()
    : error;
}
