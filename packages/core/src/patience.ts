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
 * If two transactions wait for each other, PostgreSQL cancels one of them. It checks each one when
 * it has waited for deadlock_timeout, so the app's work could be the one that is cancelled. The undo
 * therefore stops waiting before anyone can have waited for it that long. The time counts from its
 * first lock, because one undo can wait several times.
 *
 * Below that limit it waits about as long as it would take to start again. Everyone who needs its
 * rows is waiting too, and if two transactions block each other, more patience doesn't help.
 */
export class Patience {
  readonly #tx: PoolClient;
  readonly #statementTimeoutMs: number;
  readonly #until: number;

  private constructor(tx: PoolClient, statementTimeoutMs: number, until: number) {
    this.#tx = tx;
    this.#statementTimeoutMs = statementTimeoutMs;
    this.#until = until;
  }

  /** Starts the clock. Call this before the first lock is taken. `began` is when this try began. */
  static async start(
    tx: PoolClient,
    {
      began,
      deadline,
      statementTimeoutMs,
    }: { began: number; deadline: number; statementTimeoutMs: number },
  ): Promise<Patience> {
    const { rows } = await tx.query<{ ms: number }>(
      `select setting::int as ms from pg_settings where name = 'deadlock_timeout'`,
    );
    const now = performance.now();
    const deadlockMs = rows[0]?.ms ?? 1_000;
    const wait = Math.min(Math.max(now - began, 0.2 * deadlockMs), 0.8 * deadlockMs);
    return new Patience(tx, statementTimeoutMs, Math.min(deadline, now + wait));
  }

  /** Runs a statement that takes locks. All its waits together have to fit into the time left. */
  async lock(sql: string, values: unknown[]): Promise<void> {
    const left = this.#left();
    await this.#limit(left, left > 1 ? left : this.#statementTimeoutMs);
    try {
      await this.#tx.query(sql, values);
    } catch (error) {
      // Only the limit above is this short, so it was the waiting that took too long.
      throw left > 1 && error instanceof pg.DatabaseError && error.code === QUERY_CANCELED
        ? new LockedOutError()
        : error;
    }
  }

  /** Call this when all rows are locked. Writing may take long, but there is little left to wait for. */
  async startWriting(): Promise<void> {
    await this.#limit(this.#left(), this.#statementTimeoutMs);
  }

  #left(): number {
    const left = Math.floor(this.#until - performance.now());
    return left < SHORTEST_WAIT_MS ? 1 : left;
  }

  async #limit(lockMs: number, statementMs: number): Promise<void> {
    await this.#tx.query(
      `select set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)`,
      [String(lockMs), String(statementMs)],
    );
  }
}

/** Turns PostgreSQL's ways of saying "someone else has it" into one error. */
export function asLockedOut(error: unknown): unknown {
  return error instanceof pg.DatabaseError &&
    (error.code === LOCK_NOT_AVAILABLE || error.code === DEADLOCK)
    ? new LockedOutError()
    : error;
}
