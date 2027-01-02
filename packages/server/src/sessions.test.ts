import { expect, it } from 'vitest';
import { MAX_AGE, MAX_IDLE, MAX_SESSIONS_EACH, Sessions } from './sessions.js';

it('ends a session that nobody used for an hour', () => {
  let now = 0;
  const sessions = new Sessions(() => now);
  const secret = sessions.start('asha');
  now += MAX_IDLE - 1;
  expect(sessions.use(secret)).toBe('asha');
  now += MAX_IDLE - 1;
  expect(sessions.use(secret)).toBe('asha');
  now += MAX_IDLE;
  expect(sessions.use(secret)).toBeUndefined();
  expect(sessions.size).toBe(0);
});

it('ends a session after a working day, however much it is used', () => {
  let now = 0;
  const sessions = new Sessions(() => now);
  const secret = sessions.start('asha');
  for (; now < MAX_AGE; now += MAX_IDLE / 2) {
    expect(sessions.use(secret)).toBe('asha');
  }
  expect(sessions.use(secret)).toBeUndefined();
});

it('keeps only the newest sessions of one person, and forgets what is over', () => {
  let now = 0;
  const sessions = new Sessions(() => now);
  const secrets = Array.from({ length: MAX_SESSIONS_EACH + 2 }, () => sessions.start('asha'));
  const other = sessions.start('ben');
  expect(new Set(secrets).size).toBe(MAX_SESSIONS_EACH + 2);
  expect(secrets.filter((secret) => sessions.use(secret) === undefined)).toEqual(
    secrets.slice(0, 2),
  );
  expect(sessions.use(other)).toBe('ben');
  sessions.end(other);
  expect(sessions.use(other)).toBeUndefined();
  now += MAX_IDLE;
  sessions.start('chris');
  expect(sessions.size).toBe(1);
});

it('knows nobody by a made-up secret', () => {
  const sessions = new Sessions();
  sessions.start('asha');
  for (const secret of ['', 'asha', '__proto__']) {
    expect(sessions.use(secret)).toBeUndefined();
  }
});
