import { createInterface } from 'node:readline/promises';
import { Cancelled, type Io } from './command.js';

/** Asks questions at a terminal. Ctrl+C and Ctrl+D stop the command. */
export function askAt(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): NonNullable<Io['ask']> {
  return async (question) => {
    const terminal = createInterface({ input, output, terminal: true });
    try {
      return await new Promise<string>((resolve, reject) => {
        terminal.once('close', () => {
          output.write('\n');
          reject(new Cancelled());
        });
        terminal.question(question).then(resolve, reject);
      });
    } finally {
      terminal.removeAllListeners('close');
      terminal.close();
    }
  };
}
