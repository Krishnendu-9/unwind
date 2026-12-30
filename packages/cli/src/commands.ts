import type { Command } from './command.js';
import { forgetCommand, pruneCommand, scrubCommand } from './housekeeping.js';
import { log, show } from './log.js';
import { rules } from './rules.js';
import { sealCommand, verifyCommand } from './seal.js';
import { serveCommand } from './serve.js';
import { doctorCommand, init, trackCommand, untrackCommand } from './setup.js';
import { trustCommand } from './trust.js';
import { applyCommand, planCommand } from './undo.js';
import { userCommand } from './user.js';

export const COMMANDS: ReadonlyMap<string, Command> = new Map([
  ['init', init],
  ['track', trackCommand],
  ['untrack', untrackCommand],
  ['log', log],
  ['show', show],
  ['plan', planCommand],
  ['apply', applyCommand],
  ['user', userCommand],
  ['serve', serveCommand],
  ['rules', rules],
  ['doctor', doctorCommand],
  ['prune', pruneCommand],
  ['forget', forgetCommand],
  ['scrub', scrubCommand],
  ['trust', trustCommand],
  ['seal', sealCommand],
  ['verify', verifyCommand],
]);
