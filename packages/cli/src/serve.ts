import { isIP } from 'node:net';
import { describeError, hasAccounts, printable } from '@unwind/core';
import { noMore, UsageError } from './args.js';
import { EXIT, type Command, type Flags } from './command.js';
import type { CompanySignIn, ServerOptions } from '@unwind/server';

const LOCAL = ['127.0.0.1', '::1', 'localhost'];

export const serveCommand: Command = {
  usage:
    'serve [--port 4680] [--host 127.0.0.1] [--proxy <addresses>] [--log text|json] [--second-person-over <rows>] [--company <issuer> --client <id> --address <url> [--claim <name>]]',
  summary: 'Show actions and undo them on a web page',
  help: `  --port <number>  4680 unless given
  --host <name>    127.0.0.1 unless given, which only this computer can reach
  --proxy <addr>   the address of a server in front that passes requests on, such as one with HTTPS.
                   Separate several with commas. Otherwise everyone behind it counts as one, and ten
                   wrong tokens from anybody make all of them wait for a minute
  --log <format>   text unless given, which lists errors and wrong tokens for a person. With json,
                   every request is listed too, one JSON object on each line, for a program
  --second-person-over <rows>
                   an undo that changes more rows than this waits until a second person confirms it

  The page asks for an access token. To give someone one, run: unwind user add

  People can also sign in with their company's account, if it speaks OpenID Connect:

  --company <issuer>  such as https://accounts.google.com
  --client <id>       what the company calls this server. Its secret belongs in UNWIND_CLIENT_SECRET
  --address <url>     where browsers reach this page, such as https://unwind.example.com. Tell the
                      company that <url>/sign-in/back is where people come back to
  --claim <name>      which of the company's facts says who somebody is: email unless given

  Each person still needs an account here: unwind user add <name> --role <role> --sign-in <email>`,
  options: {
    port: { type: 'string' },
    host: { type: 'string' },
    proxy: { type: 'string' },
    log: { type: 'string' },
    'second-person-over': { type: 'string' },
    company: { type: 'string' },
    client: { type: 'string' },
    address: { type: 'string' },
    claim: { type: 'string' },
  },
  prepare: (args, flags) => {
    noMore(args);
    const port = parsePort(flags.text('port') ?? '4680');
    const host = flags.text('host') ?? '127.0.0.1';
    const proxy = parseProxy(flags.text('proxy'));
    const format = flags.text('log') ?? 'text';
    if (format !== 'text' && format !== 'json') {
      throw new UsageError(`'${format}' is not a format for the log. Use text or json`);
    }
    const secondPersonOver = parseRows(flags.text('second-person-over'));
    const company = parseCompany(flags);
    return async ({ env, pool, out, err, untilStopped }) => {
      // Loaded here, so that the other commands don't have to wait for it.
      const { createServer, findWebPage } = await import('@unwind/server');
      const server = await createServer(pool, {
        webRoot: findWebPage(),
        ...(format === 'json' ? jsonLog(err) : textLog(err)),
        ...(proxy !== undefined && { proxy }),
        ...(secondPersonOver !== undefined && { secondPersonOver }),
        ...(company && {
          companySignIn: {
            ...company,
            ...(env.UNWIND_CLIENT_SECRET && { clientSecret: env.UNWIND_CLIENT_SECRET }),
          },
        }),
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

type Log = Pick<ServerOptions, 'onError' | 'onWarning' | 'onRequest'>;

function textLog(write: (text: string) => void): Log {
  const now = (): string => new Date().toISOString();
  return {
    onError: (error, requestId) => {
      write(`${now()} Request ${requestId} failed\n${describeFault(error)}`);
    },
    onWarning: (text) => {
      write(`${now()} ${text}\n`);
    },
  };
}

/** One object on each line. JSON itself makes sure that no text can start a line of its own. */
function jsonLog(write: (text: string) => void): Log {
  const line = (level: string, event: string, more: object): void => {
    write(`${JSON.stringify({ time: new Date().toISOString(), level, event, ...more })}\n`);
  };
  return {
    onError: ({ name, message, stack }, requestId) => {
      line('error', 'fault', { requestId, message: `${name}: ${message}`, stack });
    },
    onWarning: (message) => {
      line('warn', 'warning', { message });
    },
    onRequest: (entry) => {
      line('info', 'request', entry);
    },
  };
}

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

/** All of it or nothing. What the provider says about somebody must not travel unprotected. */
function parseCompany(flags: Flags): CompanySignIn | undefined {
  const given = ['company', 'client', 'address', 'claim'].filter(
    (name) => flags.text(name) !== undefined,
  );
  if (given.length === 0) {
    return undefined;
  }
  const clientId = flags.text('client');
  if (!given.includes('company') || !clientId || !given.includes('address')) {
    throw new UsageError('--company, --client and --address belong together');
  }
  const claim = flags.text('claim');
  const address = parseAddress('address', flags.text('address') ?? '');
  if (address.pathname !== '/' || address.search !== '') {
    throw new UsageError('--address has to end after the name, without a path');
  }
  return {
    issuer: parseAddress('company', flags.text('company') ?? '').href,
    clientId,
    address: address.origin,
    ...(claim !== undefined && { claim }),
  };
}

function parseAddress(option: string, text: string): URL {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  const isSafe =
    url?.protocol === 'https:' ||
    // To try it out. Nothing leaves this computer then.
    (url?.protocol === 'http:' && LOCAL.includes(url.hostname.replace(/^\[|\]$/g, '')));
  if (!url || !isSafe) {
    throw new UsageError(`--${option} needs an address that starts with https://, not '${text}'`);
  }
  return url;
}

/** Zero means that every undo needs two people. */
function parseRows(text: string | undefined): number | undefined {
  if (text !== undefined && !/^\d{1,9}$/.test(text)) {
    throw new UsageError(`'${text}' is not a number of rows`);
  }
  return text === undefined ? undefined : Number(text);
}

function parsePort(text: string): number {
  const port = Number(text);
  if (!/^\d+$/.test(text) || port > 65_535) {
    throw new UsageError(`'${text}' is not a port number`);
  }
  return port;
}
