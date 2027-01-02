import { createHash, randomBytes } from 'node:crypto';

const MINUTE = 60_000;

/** Somebody who comes back later signs in again, which the company usually answers without asking. */
export const MAX_AGE = 8 * 60 * MINUTE;
export const MAX_IDLE = 60 * MINUTE;

/** So that nobody can fill the memory by signing in again and again. */
export const MAX_SESSIONS_EACH = 10;

interface Session {
  signIn: string;
  startedAt: number;
  usedAt: number;
}

/**
 * Who is signed in with the company's account. Only what the company calls them is kept: what they
 * may do is looked up for every request. In memory, so everyone signs in again after a restart.
 */
export class Sessions {
  /** By a hash of the secret in the cookie. */
  readonly #sessions = new Map<string, Session>();
  readonly #now: () => number;

  /** `now` gives milliseconds. By default they don't jump when the computer's clock is set. */
  constructor(now = (): number => performance.now()) {
    this.#now = now;
  }

  get size(): number {
    return this.#sessions.size;
  }

  /** Returns the secret for the cookie. */
  start(signIn: string): string {
    this.#forgetOld();
    const own = [...this.#sessions].filter(([, session]) => session.signIn === signIn);
    for (const [key] of own.slice(0, Math.max(0, own.length - MAX_SESSIONS_EACH + 1))) {
      this.#sessions.delete(key);
    }
    const secret = randomBytes(32).toString('base64url');
    const now = this.#now();
    this.#sessions.set(keyOf(secret), { signIn, startedAt: now, usedAt: now });
    return secret;
  }

  /** Who this session belongs to. Undefined if it has ended, or never was one. */
  use(secret: string): string | undefined {
    const key = keyOf(secret);
    const session = this.#sessions.get(key);
    if (!session || this.#isOver(session)) {
      this.#sessions.delete(key);
      return undefined;
    }
    session.usedAt = this.#now();
    return session.signIn;
  }

  end(secret: string): void {
    this.#sessions.delete(keyOf(secret));
  }

  #isOver({ startedAt, usedAt }: Session): boolean {
    const now = this.#now();
    return now - startedAt >= MAX_AGE || now - usedAt >= MAX_IDLE;
  }

  #forgetOld(): void {
    for (const [key, session] of this.#sessions) {
      if (this.#isOver(session)) {
        this.#sessions.delete(key);
      }
    }
  }
}

/** The time it takes to find a hash says nothing about the secret. */
function keyOf(secret: string): string {
  return createHash('sha256').update(secret).digest('base64url');
}
