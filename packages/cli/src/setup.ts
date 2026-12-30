import {
  describeError,
  doctor,
  install,
  printable,
  renderDoctor,
  track,
  untrack,
} from '@unwind/core';
import { noMore, UsageError } from './args.js';
import { EXIT, type Command, type Context } from './command.js';

export const init: Command = {
  usage: 'init',
  summary: 'Install Unwind in the database, or update it',
  prepare: (args) => {
    noMore(args);
    return async ({ pool, out }) => {
      const { applied, schemaChangeDetection } = await install(pool);
      out(
        applied.length === 0
          ? 'Unwind is already up to date.\n'
          : `Unwind is installed (${applied.length} new ${applied.length === 1 ? 'migration' : 'migrations'}). Next, run: unwind track <table>\n`,
      );
      if (schemaChangeDetection === 'layout-comparison') {
        out(
          'This server does not allow event triggers for this user. After changing the structure of a table, run unwind track for it again.\n',
        );
      }
      return EXIT.ok;
    };
  },
};

export const trackCommand: Command = {
  usage: 'track <table>... [--allow-truncate]',
  summary: 'Start recording changes to tables, or repair their triggers',
  help: `  --allow-truncate  don't block TRUNCATE. The rows it removes can't be put back`,
  options: { 'allow-truncate': { type: 'boolean' } },
  prepare: (tables, flags) => {
    const options = flags.has('allow-truncate') ? { allowTruncate: true } : {};
    return forEachTable(tables, async ({ pool, out }, table) => {
      await track(pool, table, options);
      out(`Tracking ${printable(table)}\n`);
    });
  },
};

export const untrackCommand: Command = {
  usage: 'untrack <table>...',
  summary: 'Stop recording changes to tables. The log is kept',
  prepare: (tables) =>
    forEachTable(tables, async ({ pool, out }, table) => {
      await untrack(pool, table);
      out(`No longer tracking ${printable(table)}\n`);
    }),
};

/** One table that doesn't work must not hide what happened to the others. */
function forEachTable(
  tables: readonly string[],
  fn: (context: Context, table: string) => Promise<void>,
): (context: Context) => Promise<number> {
  if (tables.length === 0) {
    throw new UsageError('Name at least one table');
  }
  return async (context) => {
    let code: number = EXIT.ok;
    for (const table of tables) {
      try {
        await fn(context, table);
      } catch (error) {
        context.err(`${describeError(error)}\n`);
        code = EXIT.failed;
      }
    }
    return code;
  };
}

export const doctorCommand: Command = {
  usage: 'doctor',
  summary: 'Check that Unwind sees every change',
  prepare: (args) => {
    noMore(args);
    return async ({ pool, out }) => {
      const report = await doctor(pool);
      out(renderDoctor(report));
      return report.healthy ? EXIT.ok : EXIT.failed;
    };
  },
};
