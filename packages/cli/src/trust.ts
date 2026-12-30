import { distrustCode, listAppCode, printable, trustCode, visibleCode } from '@unwind/core';
import { noMore, UsageError } from './args.js';
import { confirm, counted, EXIT, type Command } from './command.js';

export const trustCommand: Command = {
  usage: 'trust [<name>] [--remove] [--yes]',
  summary: 'Look at code of the app that an undo would run, and approve it',
  help: `  Triggers, constraints and defaults run with the rights of whoever undoes. Code of someone
  with fewer rights has to be approved first. If it changes, it has to be approved again.
  Without a name, it lists them. Put quotes around the name.
  --remove  take an approval back`,
  options: { remove: { type: 'boolean' }, yes: { type: 'boolean' } },
  prepare: ([name, ...rest], flags) => {
    noMore(rest);
    if (flags.has('remove')) {
      if (name === undefined) {
        throw new UsageError('Name the code whose approval you want to take back');
      }
      return async ({ pool, out }) => {
        const found = await distrustCode(pool, name);
        out(found ? `${name} is no longer approved\n` : `${name} was not approved\n`);
        return found ? EXIT.ok : EXIT.failed;
      };
    }
    return async (context) => {
      const { pool, out, err, user } = context;
      const all = await listAppCode(pool);
      if (name === undefined) {
        out(
          all.length === 0
            ? 'Undos run no code that would need approval.\n'
            : all
                .map(
                  (code) =>
                    `${code.trusted ? '✅' : '❌'} ${printable(code.name)}, by ${printable(code.owner)}\n`,
                )
                .join(''),
        );
        return EXIT.ok;
      }
      const code = all.find((one) => one.name === name);
      if (!code) {
        err(`There is no such code: ${name}. To list what there is, run: unwind trust\n`);
        return EXIT.failed;
      }
      if (code.trusted) {
        out(`${name} is already approved\n`);
        return EXIT.ok;
      }
      const { lines, hidden } = visibleCode(code.source);
      out(
        `${lines.join('\n')}\n\nThis has ${counted(lines.length, 'line')} and belongs to ${printable(code.owner)}. Undos would run it with all rights of whoever undoes, and so everything that it calls.\n`,
      );
      if (hidden) {
        out(
          "⚠️  It has characters that can't be seen, or that look like a space. They are written as \\u{…} here. Find out why before you approve it.\n",
        );
      }
      const refused = await confirm(context, flags, 'Approve it?');
      if (refused !== undefined) {
        return refused;
      }
      await trustCode(pool, code, user === undefined ? {} : { by: user });
      out(`Approved ${name}\n`);
      return EXIT.ok;
    };
  },
};
