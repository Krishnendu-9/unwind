import { describe, expect, it } from 'vitest';
import { run } from './run.js';

describe('run', () => {
  it.each(['--help', '-h'])('prints usage and exits 0 for %s', (flag) => {
    const result = run([flag]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Usage: unwind');
    expect(result.stderr).toBe('');
  });

  it('exits 2 when no command is given', () => {
    const result = run([]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('Usage: unwind');
  });

  it('exits 2 and names an unknown command', () => {
    const result = run(['nonsense']);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Unknown command 'nonsense'");
  });
});
