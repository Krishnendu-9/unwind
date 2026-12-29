import {
  addRule,
  approveRule,
  describeError,
  doctor,
  forget,
  getAction,
  install,
  listActions,
  listRules,
  prune,
  rejectRule,
  renderAction,
  renderActions,
  renderDoctor,
  renderRules,
  track,
  untrack,
  type NewRule,
} from '@unwind/core';
import { parseColumn, parseCopy, parseDuration, parseId, parseKey, UsageError } from './args.js';
import { confirm, EXIT, type Command, type Context, type Flags } from './command.js';
import { serveCommand } from './serve.js';
import { suggest } from './suggest.js';
import { applyCommand, planCommand } from './undo.js';

const init: Command = {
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

const trackCommand: Command = {
  usage: 'track <table>... [--allow-truncate]',
  summary: 'Start recording changes to tables, or repair their triggers',
  help: `  --allow-truncate  don't block TRUNCATE. The rows it removes can't be put back`,
  options: { 'allow-truncate': { type: 'boolean' } },
  prepare: (tables, flags) => {
    const options = flags.has('allow-truncate') ? { allowTruncate: true } : {};
    return forEachTable(tables, async ({ pool, out }, table) => {
      await track(pool, table, options);
      out(`Tracking ${table}\n`);
    });
  },
};

const untrackCommand: Command = {
  usage: 'untrack <table>...',
  summary: 'Stop recording changes to tables. The log is kept',
  prepare: (tables) =>
    forEachTable(tables, async ({ pool, out }, table) => {
      await untrack(pool, table);
      out(`No longer tracking ${table}\n`);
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

const log: Command = {
  usage: 'log [--since 3h] [--actor <name>] [--limit 20]',
  summary: 'List what was done, newest first',
  options: {
    since: { type: 'string' },
    actor: { type: 'string' },
    limit: { type: 'string' },
  },
  prepare: (args, flags) => {
    noMore(args);
    const since = flags.text('since');
    const actor = flags.text('actor');
    const limit = flags.text('limit');
    const filter = {
      ...(since === undefined ? {} : { since: parseDuration(since) }),
      ...(actor === undefined ? {} : { actor }),
      ...(limit === undefined ? {} : { limit: parseId(limit, 'limit') }),
    };
    return async ({ pool, out }) => {
      out(renderActions(await listActions(pool, filter)));
      return EXIT.ok;
    };
  },
};

const show: Command = {
  usage: 'show <action> [--expand]',
  summary: 'Show what one action changed',
  help: '  --expand  show every row and whole values',
  options: { expand: { type: 'boolean' } },
  prepare: ([text, ...rest], flags) => {
    noMore(rest);
    if (text === undefined) {
      throw new UsageError('Give the number of an action. unwind log lists them.');
    }
    const id = parseId(text, 'action');
    return async ({ pool, out }) => {
      out(renderAction(await getAction(pool, id), { expand: flags.has('expand') }));
      return EXIT.ok;
    };
  },
};

const rules: Command = {
  usage: 'rules list | add <kind> <column> | suggest [<table>...] | approve <rule> | reject <rule>',
  summary: 'Say what Unwind should know about columns',
  help: `  add counter products.stock [--min 0]
      It only goes up and down, so an undo reverses the difference
  add copy orders.unit_price=products.price via product_id
      It is copied from another table when a row is saved
  add ignore products.updated_at
      It changes by itself and never matters
  add external customers.welcome_sent_at
      It stands for something outside the database, such as an email
  suggest [<table>...] [--yes]
      Ask an AI model which columns are copies and counters. It gets names, types and
      keys, never data, and you see them first. Nothing is used until you approve it`,
  options: { min: { type: 'string' }, yes: { type: 'boolean' } },
  prepare: ([word, ...args], flags) => {
    switch (word) {
      case 'list':
        noMore(args);
        return async ({ pool, out }) => {
          out(renderRules(await listRules(pool)));
          return EXIT.ok;
        };
      case 'add': {
        const rule = parseRule(args, flags);
        return async ({ pool, out, user }) => {
          const id = await addRule(pool, {
            ...rule,
            ...(user === undefined ? {} : { createdBy: user }),
          });
          out(`Added rule ${id}\n`);
          return EXIT.ok;
        };
      }
      case 'suggest':
        return (context) => suggest(context, args, flags);
      case 'approve':
      case 'reject': {
        const [text = '', ...rest] = args;
        noMore(rest);
        const id = parseId(text, 'rule');
        return async ({ pool, out, user }) => {
          if (word === 'approve') {
            await approveRule(pool, id, user === undefined ? {} : { by: user });
            out(`Rule ${id} is now used\n`);
          } else {
            await rejectRule(pool, id);
            out(`Rule ${id} is not used\n`);
          }
          return EXIT.ok;
        };
      }
      default:
        throw new UsageError('Say list, add, suggest, approve or reject');
    }
  },
};

function parseRule([kind, ...args]: readonly string[], flags: Flags): NewRule {
  const min = flags.text('min');
  if (min !== undefined && (kind !== 'counter' || !/^-?\d+(\.\d+)?$/.test(min))) {
    throw new UsageError('--min takes a number, and is only for counters');
  }
  if (kind === 'copy') {
    return { kind, ...parseCopy(args) };
  }
  const [name = '', ...rest] = args;
  noMore(rest);
  switch (kind) {
    case 'counter':
      return { kind, ...parseColumn(name), ...(min === undefined ? {} : { minValue: min }) };
    case 'ignore':
    case 'external':
      return { kind, ...parseColumn(name) };
    default:
      throw new UsageError('A rule is a counter, copy, ignore or external');
  }
}

const doctorCommand: Command = {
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

const pruneCommand: Command = {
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

const forgetCommand: Command = {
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
      const related = Object.entries(done.related).map(([name, rows]) => `${name} (${rows})`);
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

function counted(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function noMore(args: readonly string[]): void {
  if (args.length > 0) {
    throw new UsageError(`Unexpected '${args.join(' ')}'`);
  }
}

export const COMMANDS: ReadonlyMap<string, Command> = new Map([
  ['init', init],
  ['track', trackCommand],
  ['untrack', untrackCommand],
  ['log', log],
  ['show', show],
  ['plan', planCommand],
  ['apply', applyCommand],
  ['serve', serveCommand],
  ['rules', rules],
  ['doctor', doctorCommand],
  ['prune', pruneCommand],
  ['forget', forgetCommand],
]);
