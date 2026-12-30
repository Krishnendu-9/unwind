import { forget, printable, prune, scrub } from '@unwind/core';
import { noMore, parseColumn, parseDuration, parseKey, UsageError } from './args.js';
import { confirm, counted, EXIT, type Command } from './command.js';

export const pruneCommand: Command = {
  usage: 'prune --older-than 30d [--yes]',
  summary: 'Delete old actions from the log. They can no longer be undone',
  options: { 'older-than': { type: 'string' }, yes: { type: 'boolean' } },
  prepare: (args, flags) => {
    noMore(args);
    const age = parseDuration(flags.text('older-than') ?? '');
    return async (context) => {
      const { pool, out } = context;
      const { actions, changes } = await prune(pool, age, { dryRun: true });
      if (actions === 0) {
        out('There is nothing that old in the log.\n');
        return EXIT.ok;
      }
      out(
        `${counted(actions, 'action')} with ${counted(changes, 'changed row')} can be deleted from the log. They can't be undone after that.\n`,
      );
      const refused = await confirm(context, flags, 'Delete them now?');
      if (refused !== undefined) {
        return refused;
      }
      const done = await prune(pool, age);
      out(`Deleted ${counted(done.actions, 'action')}.\n`);
      return EXIT.ok;
    };
  },
};

export const forgetCommand: Command = {
  usage: 'forget <table> <key> [--yes]',
  summary: "Erase one row's data from the log, such as a customer's",
  help: `  The key is the row's primary key, like 7, or like order_id=1 line=2.
  The table itself is not changed. Delete the row there first.`,
  options: { yes: { type: 'boolean' } },
  prepare: ([table, ...key], flags) => {
    if (table === undefined) {
      throw new UsageError('Name a table and the primary key of a row');
    }
    const pk = parseKey(key);
    return async (context) => {
      const { pool, out, user } = context;
      const found = await forget(pool, table, pk, { dryRun: true });
      out(
        `The log has ${counted(found.changes, 'entry', 'entries')} about this row, in ${counted(found.actions, 'action')}. What is erased can't be undone or brought back.\n`,
      );
      const refused = await confirm(context, flags, 'Erase them now?');
      if (refused !== undefined) {
        return refused;
      }
      const done = await forget(pool, table, pk, user === undefined ? {} : { by: user });
      const lines = [`Erased ${counted(done.changes, 'entry', 'entries')}.`];
      if (done.stillExists) {
        lines.push(
          `The row is still in ${table}. When it changes or is deleted, its data is recorded again. Delete it there first, then run this again.`,
        );
      }
      const related = Object.entries(done.related).map(
        ([name, rows]) => `${printable(name)} (${rows})`,
      );
      if (related.length > 0) {
        lines.push(`The log still has rows that belong to it: ${related.join(', ')}.`);
      }
      lines.push(
        'Not covered: descriptions of actions, names of the people who did them, and backups.',
        '',
      );
      out(lines.join('\n'));
      return EXIT.ok;
    };
  },
};

export const scrubCommand: Command = {
  usage: 'scrub <table>.<column> [--yes]',
  summary: "Take a column's values out of the log, such as password hashes",
  help: `  First keep new values out: unwind rules add redact <table>.<column>
  An undo of older actions can't put these values back after this.`,
  options: { yes: { type: 'boolean' } },
  prepare: ([name = '', ...rest], flags) => {
    noMore(rest);
    const { table, column } = parseColumn(name);
    return async (context) => {
      const { pool, out } = context;
      const { changes, undoPlans } = await scrub(pool, table, column, { dryRun: true });
      if (changes === 0 && undoPlans === 0) {
        out('The log has nothing to take out.\n');
        return EXIT.ok;
      }
      out(
        `${counted(changes, 'entry', 'entries')} in the log and ${counted(undoPlans, 'stored undo plan')} hold values of ${name}. What is taken out can't be brought back.\n`,
      );
      const refused = await confirm(context, flags, 'Take them out now?');
      if (refused !== undefined) {
        return refused;
      }
      const done = await scrub(pool, table, column);
      out(
        `Changed ${counted(done.changes, 'entry', 'entries')}. Backups, and PostgreSQL's own files until it cleans up, still hold the old values.\n`,
      );
      return EXIT.ok;
    };
  },
};
