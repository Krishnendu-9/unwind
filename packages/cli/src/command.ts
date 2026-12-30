import type { Pool } from 'pg';
import type { ParseArgsConfig } from 'node:util';

export const EXIT = { ok: 0, usage: 2, needsAnswers: 3, stale: 4, failed: 5 } as const;

/** The tool's connection to the outside, so that tests can stand in for a person. */
export interface Io {
  env: Readonly<Record<string, string | undefined>>;
  /** The name of the person at this computer. */
  user: string | undefined;
  out: (text: string) => void;
  err: (text: string) => void;
  /** Asks a question and waits for the answer. Left out if nobody is at a terminal. */
  ask?: (question: string) => Promise<string>;
  /** Waits until someone stops the program. */
  untilStopped: () => Promise<void>;
}

export interface Context extends Io {
  pool: Pool;
}

export interface Command {
  usage: string;
  summary: string;
  help?: string;
  options?: NonNullable<ParseArgsConfig['options']>;
  /** Checks the arguments, and returns what to do once there is a connection. */
  prepare: (args: readonly string[], flags: Flags) => (context: Context) => Promise<number>;
}

export class Flags {
  readonly #values: Readonly<Record<string, unknown>>;

  constructor(values: Readonly<Record<string, unknown>>) {
    this.#values = values;
  }

  text(name: string): string | undefined {
    const value = this.#values[name];
    return typeof value === 'string' ? value : undefined;
  }

  has(name: string): boolean {
    return this.#values[name] === true;
  }
}

/** Thrown when a person stops a command. */
export class Cancelled extends Error {
  constructor() {
    super('Cancelled. Nothing was changed.');
  }
}

/** Makes sure that somebody wants this. Returns an exit code if it can't go ahead. */
export async function confirm(
  { ask, err }: Io,
  flags: Flags,
  question: string,
): Promise<number | undefined> {
  if (flags.has('yes')) {
    return undefined;
  }
  if (!ask) {
    err('Nothing was changed. Add --yes to go ahead.\n');
    return EXIT.usage;
  }
  if (!/^y(es)?$/i.test((await ask(`${question} [y/N] `)).trim())) {
    throw new Cancelled();
  }
  return undefined;
}

export function counted(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
