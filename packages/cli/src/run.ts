export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const EXIT_OK = 0;
const EXIT_USAGE = 2;

const USAGE = `Usage: unwind <command>

No commands are available yet.

Options:
  -h, --help  show this help
`;

export function run(args: readonly string[]): RunResult {
  const [command] = args;
  if (command === '--help' || command === '-h') {
    return { exitCode: EXIT_OK, stdout: USAGE, stderr: '' };
  }
  const problem = command === undefined ? '' : `Unknown command '${command}'\n\n`;
  return { exitCode: EXIT_USAGE, stdout: '', stderr: problem + USAGE };
}
