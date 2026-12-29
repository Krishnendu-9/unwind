import { parseArgs } from 'node:util';
import { describeError, InvalidAnswersError, printable } from '@unwind/core';
import pg from 'pg';
import { UsageError } from './args.js';
import { EXIT, Flags, type Command, type Io } from './command.js';
import { COMMANDS } from './commands.js';

const width = Math.max(...[...COMMANDS.keys()].map((name) => name.length));

const USAGE = `Usage: unwind <command>

Undoes one past action in a PostgreSQL database and keeps all later work.

${[...COMMANDS].map(([name, { summary }]) => `  ${name.padEnd(width)}  ${summary}`).join('\n')}

unwind <command> --help explains a command.

The database is taken from DATABASE_URL, or from PGHOST, PGDATABASE, PGUSER and PGPASSWORD.

Exit codes: 0 done, 2 wrong usage, 3 questions need answers, 4 the preview is out of date,
5 failed or stopped.
`;

/** Runs one command and returns its exit code. */
export async function run(args: readonly string[], outside: Io): Promise<number> {
  const io = onlyText(outside);
  const [name, ...rest] = args;
  if (name === '--help' || name === '-h' || name === 'help') {
    io.out(USAGE);
    return EXIT.ok;
  }
  const command = COMMANDS.get(name ?? '');
  if (!command) {
    io.err(`${name === undefined ? '' : `Unknown command '${name}'\n\n`}${USAGE}`);
    return EXIT.usage;
  }

  let pool: pg.Pool | undefined;
  try {
    const { values, positionals } = readArgs(command, rest);
    if (values.help === true) {
      io.out(`${command.summary}.\n\n${describeUsage(command)}`);
      return EXIT.ok;
    }
    const start = command.prepare(positionals, new Flags(values));
    pool = connect(io.env);
    return await start({ ...io, pool });
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`${describeError(error)}\n\n${describeUsage(command)}`);
      return EXIT.usage;
    }
    io.err(`${describeError(error)}\n`);
    return error instanceof InvalidAnswersError ? EXIT.usage : EXIT.failed;
  } finally {
    await pool?.end();
  }
}

/**
 * Lets nothing but text and new lines out. Much of what is printed comes from the app and its users,
 * and a terminal obeys commands that are hidden in text.
 */
function onlyText({ out, err, ask, ...io }: Io): Io {
  const clean = (text: string): string => text.split('\n').map(printable).join('\n');
  return {
    ...io,
    out: (text) => {
      out(clean(text));
    },
    err: (text) => {
      err(clean(text));
    },
    ...(ask && { ask: (question: string) => ask(printable(question)) }),
  };
}

function readArgs(
  { options }: Command,
  args: string[],
): { values: Record<string, unknown>; positionals: string[] } {
  try {
    return parseArgs({
      args,
      options: { ...options, help: { type: 'boolean', short: 'h' } },
      allowPositionals: true,
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

function describeUsage({ usage, help }: Command): string {
  return `Usage: unwind ${usage}\n${help === undefined ? '' : `\n${help}\n`}`;
}

/** A password on the command line would be visible to others, so there is no option for it. */
function connect(env: Io['env']): pg.Pool {
  const url = env.DATABASE_URL;
  // Without any of these, pg would try a database on this computer that nobody named.
  if (!url && !['PGHOST', 'PGDATABASE', 'PGUSER', 'PGSERVICE'].some((name) => env[name])) {
    throw new UsageError(
      'Say which database to use: set DATABASE_URL, or PGHOST, PGDATABASE, PGUSER and PGPASSWORD',
    );
  }
  const pool = new pg.Pool({
    ...(url ? { connectionString: url } : {}),
    connectionTimeoutMillis: 10_000,
    application_name: 'unwind',
  });
  // A connection that breaks while idle would otherwise end the program. The next query reports it.
  pool.on('error', () => undefined);
  return pool;
}
