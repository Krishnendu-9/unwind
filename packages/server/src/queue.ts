/** Thrown when so many are waiting already that there is no point in joining them. */
export class BusyError extends Error {
  readonly statusCode = 429;

  constructor() {
    super('Unwind is busy with other previews and undos. Try again in a few seconds.');
    this.name = 'BusyError';
  }
}

/** Nobody is there to read this. The number is the one that web servers write into their logs. */
class CallerLeftError extends Error {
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

/** Runs a few jobs at a time, because each one can need a lot of memory and computing time. */
export class Queue {
  readonly #atOnce: number;
  readonly #maxWaiting: number;
  /** Who the running jobs are for. */
  readonly #running: string[] = [];
  readonly #waiting: Waiting[] = [];

  constructor(atOnce: number, maxWaiting: number) {
    this.#atOnce = atOnce;
    this.#maxWaiting = maxWaiting;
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
    if (this.#running.length < this.#atOnce) {
      this.#running.push(caller);
      return;
    }
    if (this.#waiting.length >= this.#maxWaiting) {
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
    // Someone who asks for many at once doesn't get every place while others wait.
    const other = this.#waiting.findIndex(({ caller }) => !this.#running.includes(caller));
    const [next] = this.#waiting.splice(Math.max(other, 0), 1);
    if (next) {
      this.#running.push(next.caller);
      next.start();
    }
  }
}
