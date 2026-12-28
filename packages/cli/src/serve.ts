import { UsageError } from './args.js';
import { EXIT, type Command } from './command.js';

const TOKEN = 'UNWIND_ADMIN_TOKEN';
const LOCAL = ['127.0.0.1', '::1', 'localhost'];

export const serveCommand: Command = {
  usage: 'serve [--port 4680] [--host 127.0.0.1]',
  summary: 'Show actions and undo them on a web page',
  help: `  --port <number>  4680 unless given
  --host <name>    127.0.0.1 unless given, which only this computer can reach

  The page asks for an access token. Choose a long one and put it in ${TOKEN}.
  Whoever has it can undo anything. This prints a good one:
  node -p "crypto.randomUUID()"`,
  options: { port: { type: 'string' }, host: { type: 'string' } },
  prepare: (args, flags) => {
    if (args.length > 0) {
      throw new UsageError(`Unexpected '${args.join(' ')}'`);
    }
    const port = parsePort(flags.text('port') ?? '4680');
    const host = flags.text('host') ?? '127.0.0.1';
    return async ({ pool, env, out, err, untilStopped }) => {
      // Loaded here, so that the other commands don't have to wait for it.
      const { createServer, findWebPage, MIN_TOKEN_LENGTH } = await import('@unwind/server');
      const token = env[TOKEN] ?? '';
      if (token.length < MIN_TOKEN_LENGTH) {
        throw new UsageError(
          `Put an access token of at least ${MIN_TOKEN_LENGTH} characters in ${TOKEN}`,
        );
      }
      const server = await createServer(pool, {
        token,
        webRoot: findWebPage(),
        onError: (error) => {
          err(`${error.stack ?? error.message}\n`);
        },
      });
      try {
        const address = await server.listen({ port, host });
        out(`Unwind is running at ${address}\nPress Ctrl+C to stop it.\n`);
        if (!LOCAL.includes(host)) {
          err(
            'Others can reach this address, and the access token travels to it unprotected. Put a server with HTTPS in front of it.\n',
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

function parsePort(text: string): number {
  const port = Number(text);
  if (!/^\d+$/.test(text) || port > 65_535) {
    throw new UsageError(`'${text}' is not a port number`);
  }
  return port;
}
