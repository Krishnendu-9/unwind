import { describe, expect, it } from 'vitest';
import { run } from './run.js';

async function unwind(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await run(args, {
    env,
    user: 'tester',
    out: (text) => (out += text),
    err: (text) => (err += text),
    untilStopped: () => Promise.resolve(),
  });
  return { code, out, err };
}

describe('run', () => {
  it.each([['--help'], ['-h'], ['help']])('prints usage and exits 0 for %s', async (flag) => {
    const { code, out, err } = await unwind([flag]);
    expect(code).toBe(0);
    expect(out).toContain('Usage: unwind');
    expect(err).toBe('');
  });

  it('shows help for one command without needing a database', async () => {
    const { code, out } = await unwind(['plan', '--help']);
    expect(code).toBe(0);
    expect(out).toContain('unwind plan <action>');
  });

  it('exits 2 when no command is given', async () => {
    const { code, err } = await unwind([]);
    expect(code).toBe(2);
    expect(err).toContain('Usage: unwind');
  });

  it('exits 2 and names an unknown command', async () => {
    const { code, err } = await unwind(['nonsense']);
    expect(code).toBe(2);
    expect(err).toContain("Unknown command 'nonsense'");
  });

  it('does not mistake a built-in property for a command', async () => {
    expect((await unwind(['constructor'])).code).toBe(2);
  });

  const env = { DATABASE_URL: 'postgres://nobody:hidden-word@127.0.0.1:1/none' };

  it.each([
    ['track'],
    ['log', 'extra'],
    ['log', '--since', 'yesterday'],
    ['log', '--unknown'],
    ['show'],
    ['show', 'abc'],
    ['plan', '1', '2'],
    ['apply'],
    ['rules'],
    ['rules', 'nonsense'],
    ['rules', 'approve'],
    ['prune'],
    ['prune', '--older-than', 'x'],
    ['forget', 'customers'],
  ])('exits 2 for wrong arguments, before it connects: %s %s %s', async (...args) => {
    const { code, err } = await unwind(
      args.filter((arg) => typeof arg === 'string'),
      env,
    );
    expect(code).toBe(2);
    expect(err).toContain('Usage: unwind');
  });

  it('asks for a database if none is named, instead of guessing one', async () => {
    const { code, err } = await unwind(['log']);
    expect(code).toBe(2);
    expect(err).toContain('DATABASE_URL');
  });

  it('exits 5 with a short message if the database cannot be reached, without the password', async () => {
    const { code, out, err } = await unwind(['log'], env);
    expect(code).toBe(5);
    expect(err).toContain('ECONNREFUSED');
    expect(err).not.toContain('hidden-word');
    expect(err).not.toContain('    at ');
    expect(out).toBe('');
  });
});
