/** Thrown when so many are waiting already that there is no point in joining them. */
export class BusyError extends Error {
  readonly statusCode = 429;

  constructor() {
    super('Unwind is busy with other previews and undos. Try again in a few seconds.');
    this.name = 'BusyError';
  }
}

/** Nobody is there to read this. The number is the one that web servers write into their logs. */
export class CallerLeftError extends Error {
  readonly statusCode = 499;

  constructor() {
    super('The caller left before it was their turn.');
    this.name = 'CallerLeftError';
  }
}

interface Waiting {
  caller: string;
  start: () => void;
}

/**
 * Runs a few jobs at a time, because each one can need a lot of memory and computing time. Never two
 * for the same caller, so that nobody can take every place, not even with jobs that take long.
 */
export class Queue {
  readonly #atOnce: number;
  readonly #maxWaiting: number;
  readonly #maxWaitingEach: number;
  /** Who the running jobs are for. */
  readonly #running: string[] = [];
  readonly #waiting: Waiting[] = [];

  /** `maxWaitingEach` is for one caller, and `maxWaiting` for all together. */
  constructor(atOnce: number, maxWaiting: number, maxWaitingEach: number) {
    this.#atOnce = atOnce;
    this.#maxWaiting = maxWaiting;
    this.#maxWaitingEach = maxWaitingEach;
  }

  get running(): number {
    return this.#running.length;
  }

  get waiting(): number {
    return this.#waiting.length;
  }

  /** Runs `work` when it is its turn, unless the caller has left by then, which `signal` tells. */
  async run<T>(caller: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    await this.#enter(caller, signal);
    try {
      return await work();
    } finally {
      this.#running.splice(this.#running.indexOf(caller), 1);
      this.#startNext();
    }
  }

  async #enter(caller: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      throw new CallerLeftError();
    }
    if (this.#running.length < this.#atOnce && !this.#running.includes(caller)) {
      this.#running.push(caller);
      return;
    }
    const own = this.#waiting.filter((entry) => entry.caller === caller).length;
    if (this.#waiting.length >= this.#maxWaiting || own >= this.#maxWaitingEach) {
      throw new BusyError();
    }
    await new Promise<void>((resolve, reject) => {
      const leave = (): void => {
        this.#waiting.splice(this.#waiting.indexOf(entry), 1);
        reject(new CallerLeftError());
      };
      const entry: Waiting = {
        caller,
        start: () => {
          signal.removeEventListener('abort', leave);
          resolve();
        },
      };
      signal.addEventListener('abort', leave, { once: true });
      this.#waiting.push(entry);
    });
  }

  #startNext(): void {
    const next = this.#waiting.findIndex(({ caller }) => !this.#running.includes(caller));
    for (const { caller, start } of next < 0 ? [] : this.#waiting.splice(next, 1)) {
      this.#running.push(caller);
      start();
    }
  }
}
