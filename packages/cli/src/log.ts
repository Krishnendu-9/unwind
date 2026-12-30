import { getAction, listActions, renderAction, renderActions } from '@unwind/core';
import { noMore, parseDuration, parseId, UsageError } from './args.js';
import { EXIT, type Command } from './command.js';

export const log: Command = {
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

export const show: Command = {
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
