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

  /** Forgets one attempt that turned out to be fine. */
  takeBack(caller: string): void {
    const entry = this.#callers.get(caller);
    if (entry && entry.attempts > 1) {
      entry.attempts -= 1;
    } else {
      this.#callers.delete(caller);
    }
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
