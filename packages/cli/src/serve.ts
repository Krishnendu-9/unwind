import { isIP } from 'node:net';
import { describeError, hasAccounts, printable } from '@unwind/core';
import { UsageError } from './args.js';
import { EXIT, type Command } from './command.js';

const LOCAL = ['127.0.0.1', '::1', 'localhost'];

export const serveCommand: Command = {
  usage: 'serve [--port 4680] [--host 127.0.0.1] [--proxy <addresses>]',
  summary: 'Show actions and undo them on a web page',
  help: `  --port <number>  4680 unless given
  --host <name>    127.0.0.1 unless given, which only this computer can reach
  --proxy <addr>   the address of a server in front that passes requests on, such as one with HTTPS.
                   Separate several with commas. Otherwise everyone behind it counts as one, and ten
                   wrong tokens from anybody make all of them wait for a minute

  The page asks for an access token. To give someone one, run: unwind user add`,
  options: { port: { type: 'string' }, host: { type: 'string' }, proxy: { type: 'string' } },
  prepare: (args, flags) => {
    if (args.length > 0) {
      throw new UsageError(`Unexpected '${args.join(' ')}'`);
    }
    const port = parsePort(flags.text('port') ?? '4680');
    const host = flags.text('host') ?? '127.0.0.1';
    const proxy = parseProxy(flags.text('proxy'));
    return async ({ pool, out, err, untilStopped }) => {
      // Loaded here, so that the other commands don't have to wait for it.
      const { createServer, findWebPage } = await import('@unwind/server');
      const server = await createServer(pool, {
        webRoot: findWebPage(),
        onError: (error) => {
          err(describeFault(error));
        },
        onWarning: (text) => {
          err(`${new Date().toISOString()} ${text}\n`);
        },
        ...(proxy !== undefined && { proxy }),
      });
      try {
        const address = await server.listen({ port, host });
        out(`Unwind is running at ${address}\nPress Ctrl+C to stop it.\n`);
        try {
          if (!(await hasAccounts(pool))) {
            err('Nobody can sign in yet. To add yourself: unwind user add <name> --role admin\n');
          }
        } catch (error) {
          // The database may come back, and then the page works without starting again.
          err(`${describeError(error)}\n`);
        }
        if (!LOCAL.includes(host)) {
          err(
            'Others can reach this address, and access tokens travel to it unprotected. Put a server with HTTPS in front of it, and give its address with --proxy.\n',
          );
        }
        await untilStopped();
      } finally {
        // Waits for an undo that is still running.
        await server.close();
      }
      return EXIT.ok;
    };
  },
};

/** The message can come from the app's database. It must not look like other lines of this output. */
export function describeFault({ name, message, stack = '' }: Error): string {
  // The stack starts with the message, which could hold lines that look like calls.
  const calls = stack
    .slice(stack.indexOf(message) + message.length)
    .split('\n')
    .slice(1);
  return [printable(`${name}: ${message}`), ...calls, ''].join('\n');
}

/** Checks a list such as `10.0.0.1, 192.168.0.0/16`. */
function parseProxy(text: string | undefined): string | undefined {
  for (const part of text?.split(',') ?? []) {
    const [address = '', bits, ...rest] = part.trim().split('/');
    const most = { 0: -1, 4: 32, 6: 128 }[isIP(address)] ?? -1;
    if (
      most < 0 ||
      rest.length > 0 ||
      (bits !== undefined && !(/^\d+$/.test(bits) && Number(bits) <= most))
    ) {
      throw new UsageError(`'${part.trim()}' is not the address of a proxy, such as 10.0.0.1`);
    }
  }
  return text;
}

function parsePort(text: string): number {
  const port = Number(text);
  if (!/^\d+$/.test(text) || port > 65_535) {
    throw new UsageError(`'${text}' is not a port number`);
  }
  return port;
}
