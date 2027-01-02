import {
  addAccount,
  changeAccount,
  listAccounts,
  removeAccount,
  renewAccount,
  renderAccounts,
  ROLES,
} from '@unwind/core';
import { noMore, parseId, UsageError } from './args.js';
import { counted, EXIT, type Command } from './command.js';

export const userCommand: Command = {
  usage:
    'user [add <name> --role <role> | change <name> | renew <name> | remove <name>] [--days <n>|never] [--tables <list>|all]',
  summary: 'List, add, change, renew or remove accounts for the web page',
  help: `  --role viewer    sees all actions, the rows they changed, and previews
  --role operator  can also undo
  --role admin     can also manage the rules
  --days <n>       with add and renew: when the access token runs out, 90 unless given. Or never
  --tables <list>  with add and change: the only tables to see, such as products,orders. Or all

  Put quotes around a name with spaces. It is written down next to everything that this person
  undoes. renew gives an account a new token, and the old one stops working at once.

  Someone who sees only some tables doesn't see any action that changed another one too, and can't
  undo what would involve one. Actions that come later are treated the same.`,
  options: { role: { type: 'string' }, days: { type: 'string' }, tables: { type: 'string' } },
  prepare: ([what, ...rest], flags) => {
    const role = flags.text('role');
    const days = flags.text('days');
    const tables = parseTables(flags.text('tables'));
    if ([what, role, days, tables].every((given) => given === undefined)) {
      return async ({ pool, out }) => {
        const accounts = await listAccounts(pool);
        out(
          accounts.length === 0
            ? 'There are no accounts. To add one: unwind user add <name> --role <role>\n'
            : renderAccounts(accounts),
        );
        return EXIT.ok;
      };
    }
    const [name, ...more] = rest;
    noMore(more);
    if (
      name === undefined ||
      (what !== 'add' && what !== 'change' && what !== 'renew' && what !== 'remove')
    ) {
      throw new UsageError('Say add, change, renew or remove, and a name');
    }
    if (what !== 'add' && role !== undefined) {
      throw new UsageError('--role only goes with add');
    }
    if (tables !== undefined && what !== 'add' && what !== 'change') {
      throw new UsageError('--tables only goes with add and change');
    }
    if (days !== undefined && what !== 'add' && what !== 'renew') {
      throw new UsageError('--days only goes with add and renew');
    }
    if (what === 'change') {
      if (tables === undefined) {
        throw new UsageError('Say what to change: --tables products,orders or --tables all');
      }
      return async ({ pool, out }) => {
        const found = await changeAccount(pool, name, { tables });
        out(
          found
            ? `${name} now sees ${tables === null ? 'all tables' : `only ${tables.join(', ')}`}\n`
            : `There is no account ${name}\n`,
        );
        return found ? EXIT.ok : EXIT.failed;
      };
    }
    if (what === 'remove') {
      return async ({ pool, out }) => {
        const found = await removeAccount(pool, name);
        out(found ? `${name} can't sign in any more\n` : `There is no account ${name}\n`);
        return found ? EXIT.ok : EXIT.failed;
      };
    }
    const lifetime = parseDays(days);
    const lasts =
      lifetime.days === undefined
        ? 'It never runs out.'
        : `It runs out in ${counted(lifetime.days, 'day')}.`;
    if (what === 'renew') {
      return async ({ pool, out }) => {
        const token = await renewAccount(pool, name, lifetime);
        out(
          token === undefined
            ? `There is no account ${name}\n`
            : `This is the new access token of ${name}. It can't be shown again, and the old one has stopped working:\n\n  ${token}\n\n${lasts}\n`,
        );
        return token === undefined ? EXIT.failed : EXIT.ok;
      };
    }
    const known = ROLES.find((one) => one === role);
    if (!known) {
      throw new UsageError(`Say --role ${ROLES.join(', --role ')}`);
    }
    return async ({ pool, out, user }) => {
      const token = await addAccount(pool, {
        name,
        role: known,
        ...lifetime,
        ...(tables && { tables }),
        ...(user === undefined ? {} : { createdBy: user }),
      });
      out(
        `Added ${name} as ${known}. This is their access token. It can't be shown again:\n\n  ${token}\n\nWhoever has it can sign in as ${name}. ${lasts}\n`,
      );
      return EXIT.ok;
    };
  },
};

/** Null means all. Names are left for PostgreSQL to read, and can be quoted. */
function parseTables(text?: string): string[] | null | undefined {
  if (text === undefined || text === 'all') {
    return text === undefined ? undefined : null;
  }
  // At every comma that isn't inside quotes.
  const names = text.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((name) => name.trim());
  if (names.includes('')) {
    throw new UsageError(`'${text}' is not a list of tables. Write it like products,orders.`);
  }
  return names;
}

/** A person who leaves is easily forgotten, so a token runs out unless somebody says otherwise. */
function parseDays(text = '90'): { days?: number } {
  return text === 'never' ? {} : { days: parseId(text, 'days') };
}
