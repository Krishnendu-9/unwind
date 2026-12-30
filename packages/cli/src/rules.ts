import {
  addRule,
  approveRule,
  listRules,
  rejectRule,
  renderRules,
  scrub,
  type NewRule,
} from '@unwind/core';
import { noMore, parseColumn, parseCopy, parseId, UsageError } from './args.js';
import { counted, EXIT, type Command, type Flags } from './command.js';
import { suggest } from './suggest.js';

export const rules: Command = {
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
  add redact users.password_hash
      Its values are kept out of the log, so an undo can't put them back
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
          if (rule.kind === 'redact') {
            const { changes } = await scrub(pool, rule.table, rule.column, { dryRun: true });
            if (changes > 0) {
              out(
                `${counted(changes, 'older entry', 'older entries')} in the log still ${changes === 1 ? 'holds' : 'hold'} its values. To take them out, run: unwind scrub ${args[1] ?? ''}\n`,
              );
            }
          }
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
    case 'redact':
      return { kind, ...parseColumn(name) };
    default:
      throw new UsageError('A rule is a counter, copy, ignore, external or redact');
  }
}
