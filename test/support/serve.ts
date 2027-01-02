import { expect, vi } from 'vitest';
import { run } from '../../packages/cli/src/run.js';

export interface RunningUnwind {
  address: string;
  stop: () => Promise<void>;
}

/** Runs `unwind serve` as a person would, on any free port. */
export function serveUnwind(
  databaseUrl: string,
  ...options: readonly string[]
): Promise<RunningUnwind> {
  return serveWith({ DATABASE_URL: databaseUrl }, options);
}

export async function serveWith(
  env: Readonly<Record<string, string>>,
  options: readonly string[],
): Promise<RunningUnwind> {
  let out = '';
  let err = '';
  let finish: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const running = run(['serve', '--port', '0', ...options], {
    env,
    user: 'tester',
    out: (text) => (out += text),
    err: (text) => (err += text),
    untilStopped: () => stopped,
  });
  const started = vi.waitFor(
    () => {
      expect(out).toContain('http://');
    },
    { timeout: 60_000 },
  );
  await Promise.race([running, started]);
  const address = /http:\S+/.exec(out)?.[0] ?? '';
  expect(address, err).not.toBe('');
  return {
    address,
    stop: async () => {
      finish();
      expect(await running).toBe(0);
    },
  };
}
