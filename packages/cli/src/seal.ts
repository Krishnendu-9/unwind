import { appendFile, readFile } from 'node:fs/promises';
import {
  compareSeals,
  readSealLines,
  renderSealReport,
  sealLine,
  sealLog,
  verifyLog,
  type Seal,
} from '@unwind/core';
import { UsageError } from './args.js';
import { EXIT, type Command } from './command.js';

export const sealCommand: Command = {
  usage: 'seal [--to <file>]',
  summary: 'Seal what is new in the log, so that later changes to it show',
  help: `  --to <file>  add the newest seal to this file, and first check that the ones in it still fit

  Run this regularly, such as every hour. Until something is sealed, a change to it can't be noticed.
  Keep the lines where nobody with rights on this database can change them. They hold no data.`,
  options: { to: { type: 'string' } },
  prepare: (args, flags) => {
    noArguments(args);
    const file = flags.text('to');
    return async ({ pool, out, err }) => {
      const kept = file === undefined ? [] : await readKept(file);
      const problems = await compareSeals(pool, kept);
      if (problems.length > 0) {
        err(
          `${problems.map((problem) => `❌ ${problem}`).join('\n')}\nNothing was sealed. To see more, run: unwind verify --against ${file ?? ''}\n`,
        );
        return EXIT.failed;
      }
      const { seal, added } = await sealLog(pool);
      if (!seal) {
        out('The log is empty, so there is nothing to seal.\n');
        return EXIT.ok;
      }
      const what = added === 0 ? 'Nothing is new since' : `Sealed ${added} new entries. This is`;
      if (file === undefined) {
        out(`${what} seal ${seal.id}. Keep this line outside the database:\n\n${sealLine(seal)}\n`);
        return EXIT.ok;
      }
      if (!kept.some(({ id }) => id === seal.id)) {
        await appendFile(file, `${sealLine(seal)}\n`);
      }
      out(`${what} seal ${seal.id}, and it is in ${file}\n`);
      return EXIT.ok;
    };
  },
};

export const verifyCommand: Command = {
  usage: 'verify [--against <file>]',
  summary: 'Check that nobody changed the log since it was sealed',
  help: `  --against <file>  also compare with the lines that unwind seal gave you

  Without a file, someone with full rights could have changed the log and sealed it again.
  This reads the whole log. It exits with 5 if something is wrong.`,
  options: { against: { type: 'string' } },
  prepare: (args, flags) => {
    noArguments(args);
    const file = flags.text('against');
    return async ({ pool, out }) => {
      const kept = file === undefined ? [] : readSealLines(await readFile(file, 'utf8'));
      const report = await verifyLog(pool, { kept });
      out(renderSealReport(report));
      return report.problems.length === 0 ? EXIT.ok : EXIT.failed;
    };
  },
};

/** A new or empty file is fine. One with something else in it is probably the wrong file. */
async function readKept(file: string): Promise<Seal[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  return text.trim() === '' ? [] : readSealLines(text);
}

function noArguments(args: readonly string[]): void {
  if (args.length > 0) {
    throw new UsageError(`Unexpected '${args.join(' ')}'`);
  }
}
