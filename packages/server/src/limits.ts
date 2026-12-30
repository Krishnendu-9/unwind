import { isIPv6 } from 'node:net';

export const WINDOW_SECONDS = 60;

/** Callers that are remembered at the same time, so that many addresses can't fill the memory. */
export const MAX_CALLERS = 10_000;

/** Counts attempts, and makes a caller wait who reaches the limit within a minute. */
export class Limiter {
  /** In the order in which they run out, because every entry lasts equally long. */
  readonly #callers = new Map<string, { attempts: number; endsAt: number }>();
  readonly #limit: number;
  readonly #now: () => number;

  /** `now` gives milliseconds. By default they don't jump when the computer's clock is set. */
  constructor(limit: number, now = (): number => performance.now()) {
    this.#limit = limit;
    this.#now = now;
  }

  get size(): number {
    return this.#callers.size;
  }

  /** How long this caller has to wait. 0 if it may go on. */
  secondsToWait(caller: string): number {
    this.#forgetOld();
    const entry = this.#callers.get(caller);
    return entry && entry.attempts >= this.#limit
      ? Math.ceil((entry.endsAt - this.#now()) / 1000)
      : 0;
  }

  /** Counts one attempt, and returns how many there were within this minute. */
  count(caller: string): number {
    this.#forgetOld();
    const entry = this.#callers.get(caller) ?? {
      attempts: 0,
      endsAt: this.#now() + WINDOW_SECONDS * 1000,
    };
    entry.attempts += 1;
    this.#callers.set(caller, entry);
    if (this.#callers.size > MAX_CALLERS) {
      this.#forgetFirst();
    }
    return entry.attempts;
  }

  /** How many attempts are left before the caller has to wait. */
  left(caller: string): number {
    this.#forgetOld();
    return Math.max(0, this.#limit - (this.#callers.get(caller)?.attempts ?? 0));
  }

  #forgetOld(): void {
    const now = this.#now();
    for (const [caller, { endsAt }] of this.#callers) {
      if (endsAt > now) {
        return;
      }
      this.#callers.delete(caller);
    }
  }

  #forgetFirst(): void {
    for (const caller of this.#callers.keys()) {
      this.#callers.delete(caller);
      return;
    }
  }
}

/** What came of a try. `mistakes` counts this one too, if it was one. */
export type Outcome<T> =
  | { status: 'done'; result: T; mistakes: number }
  | { status: 'too many mistakes'; secondsToWait: number }
  | { status: 'too many waiting' };

/**
 * Limits mistakes rather than tries. Nobody knows yet whether a try that is under way is one, so a
 * caller only gets as many at the same moment as there could still be mistakes. The others wait for
 * those to end. That way many guesses at once don't get around the limit, and many people with one
 * address who arrive together don't look like a guesser.
 */
export class Tries {
  readonly #mistakes: Limiter;
  readonly #maxWaiting: number;
  readonly #callers = new Map<string, { running: number; waiting: (() => void)[] }>();

  constructor(mistakes: Limiter, maxWaiting: number) {
    this.#mistakes = mistakes;
    this.#maxWaiting = maxWaiting;
  }

  /** Callers with a try that hasn't ended. */
  get size(): number {
    return this.#callers.size;
  }

  /** `isMistake` looks at the result. If `work` fails, nobody knows, and so it doesn't count. */
  async run<T>(
    caller: string,
    work: () => Promise<T>,
    isMistake: (result: T) => boolean,
  ): Promise<Outcome<T>> {
    for (;;) {
      const secondsToWait = this.#mistakes.secondsToWait(caller);
      if (secondsToWait > 0) {
        return { status: 'too many mistakes', secondsToWait };
      }
      const others = this.#callers.get(caller);
      if (!others || others.running < this.#mistakes.left(caller)) {
        break;
      }
      if (others.waiting.length >= this.#maxWaiting) {
        return { status: 'too many waiting' };
      }
      // Then everything is looked at again, because someone else may have been faster.
      await new Promise<void>((resolve) => others.waiting.push(resolve));
    }
    const tries = this.#callers.get(caller) ?? { running: 0, waiting: [] };
    this.#callers.set(caller, tries);
    tries.running += 1;
    try {
      const result = await work();
      return {
        status: 'done',
        result,
        mistakes: isMistake(result) ? this.#mistakes.count(caller) : 0,
      };
    } finally {
      tries.running -= 1;
      if (tries.running === 0) {
        this.#callers.delete(caller);
      }
      for (const goOn of tries.waiting.splice(0)) {
        goOn();
      }
    }
  }
}

/**
 * What counts as one caller. With IPv6, one person usually has a whole /64 network, and could use
 * another address for every request.
 */
export function networkOf(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped !== undefined) {
    return mapped;
  }
  if (!isIPv6(address)) {
    return address;
  }
  // `::` stands for as many zeros as are missing from the eight groups.
  const [head = [], tail = []] = address
    .split('::')
    .map((part) => (part === '' ? [] : part.split(':')));
  const zeros = Array<string>(8 - head.length - tail.length).fill('0');
  return `${[...head, ...zeros, ...tail].slice(0, 4).join(':')}::/64`;
}
