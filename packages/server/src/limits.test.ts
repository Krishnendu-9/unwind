import { setImmediate as turn } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { Limiter, MAX_CALLERS, networkOf, Tries, WINDOW_SECONDS } from './limits.js';

describe('Limiter', () => {
  it('makes a caller wait after the last allowed attempt, and nobody else', () => {
    let now = 0;
    const limiter = new Limiter(3, () => now);
    expect([limiter.count('a'), limiter.count('a')]).toEqual([1, 2]);
    expect(limiter.secondsToWait('a')).toBe(0);
    now = 20_500;
    expect(limiter.count('a')).toBe(3);
    // Counted from the first attempt, and rounded up, so that waiting this long is enough.
    expect(limiter.secondsToWait('a')).toBe(WINDOW_SECONDS - 20);
    expect(limiter.secondsToWait('b')).toBe(0);
  });

  it('says how many attempts are left', () => {
    let now = 0;
    const limiter = new Limiter(2, () => now);
    expect(limiter.left('a')).toBe(2);
    limiter.count('a');
    expect(limiter.left('a')).toBe(1);
    limiter.count('a');
    limiter.count('a');
    expect(limiter.left('a')).toBe(0);
    expect(limiter.left('b')).toBe(2);
    now = WINDOW_SECONDS * 1000;
    expect(limiter.left('a')).toBe(2);
  });

  it('starts again when the time is over', () => {
    let now = 0;
    const limiter = new Limiter(1, () => now);
    limiter.count('a');
    now = WINDOW_SECONDS * 1000 - 1;
    expect(limiter.secondsToWait('a')).toBe(1);
    now += 1;
    expect(limiter.secondsToWait('a')).toBe(0);
    expect(limiter.count('a')).toBe(1);
  });

  it('forgets old callers, and never remembers more than its maximum', () => {
    let now = 0;
    const limiter = new Limiter(1, () => now);
    for (let n = 0; n < MAX_CALLERS + 50; n++) {
      limiter.count(`caller ${n}`);
    }
    expect(limiter.size).toBe(MAX_CALLERS);
    expect(limiter.secondsToWait('caller 49')).toBe(0);
    expect(limiter.secondsToWait('caller 50')).toBeGreaterThan(0);
    now = WINDOW_SECONDS * 1000;
    limiter.count('new');
    expect(limiter.size).toBe(1);
  });
});

describe('Tries', () => {
  /** Tries that end when the test says so, with the result that it gives. */
  function start(
    limit: number,
    { maxWaiting = 100, now = (): number => 0 } = {},
  ): {
    tries: Tries;
    begin: (caller?: string) => Promise<string>;
    end: (right: boolean) => Promise<void>;
    fail: () => Promise<void>;
    running: () => number;
  } {
    const tries = new Tries(new Limiter(limit, now), maxWaiting);
    const open: { resolve: (right: boolean) => void; reject: (error: Error) => void }[] = [];
    return {
      tries,
      begin: async (caller = 'a') => {
        const outcome = await tries.run(
          caller,
          () => new Promise<boolean>((resolve, reject) => open.push({ resolve, reject })),
          (right) => !right,
        );
        return outcome.status === 'done' ? (outcome.result ? 'right' : 'wrong') : outcome.status;
      },
      end: async (right) => {
        open.shift()?.resolve(right);
        await turn();
      },
      fail: async () => {
        open.shift()?.reject(new Error('no luck'));
        await turn();
      },
      running: () => open.length,
    };
  }

  it('lets everyone through who is right, a few at a time', async () => {
    const { tries, begin, end, running } = start(2);
    const all = Promise.all([begin(), begin(), begin(), begin(), begin()]);
    expect(running()).toBe(2);
    // Someone else doesn't have to wait for them.
    const other = begin('b');
    expect(running()).toBe(3);
    for (let n = 0; n < 6; n++) {
      await end(true);
    }
    expect(await all).toEqual(Array(5).fill('right'));
    expect(await other).toBe('right');
    expect(tries.size).toBe(0);
  });

  it('never has more under way than could still be wrong', async () => {
    const { tries, begin, end, running } = start(3);
    const all = Promise.all(Array.from({ length: 6 }, () => begin()));
    expect(running()).toBe(3);
    await end(false);
    expect(running()).toBe(2);
    await end(true);
    expect(running()).toBe(2);
    await end(false);
    expect(running()).toBe(1);
    await end(false);
    expect(running()).toBe(0);
    // Asking again doesn't help either.
    expect(await begin()).toBe('too many mistakes');
    expect(await all).toEqual([
      'wrong',
      'right',
      'wrong',
      'wrong',
      'too many mistakes',
      'too many mistakes',
    ]);
    expect(tries.size).toBe(0);
  });

  it('does not count what failed, and goes on', async () => {
    const { tries, begin, end, fail } = start(1);
    const first = expect(begin()).rejects.toThrow('no luck');
    const second = begin();
    await fail();
    await first;
    await end(true);
    expect(await second).toBe('right');
    expect(tries.size).toBe(0);
  });

  it('does not forget anyone who waits while the minute ends', async () => {
    let now = 0;
    const { begin, end, running } = start(2, { now: () => now });
    const first = begin();
    await end(false);
    const others = [begin(), begin(), begin()];
    now = WINDOW_SECONDS * 1000;
    // One mistake in the new minute, so one place is left.
    await end(false);
    expect(running()).toBe(1);
    await end(true);
    await end(true);
    expect(await Promise.all([first, ...others])).toEqual(['wrong', 'wrong', 'right', 'right']);
  });

  it('refuses when too many wait', async () => {
    const { begin, end } = start(1, { maxWaiting: 1 });
    const first = begin();
    const second = begin();
    expect(await begin()).toBe('too many waiting');
    await end(true);
    await end(true);
    expect(await Promise.all([first, second])).toEqual(['right', 'right']);
  });
});

describe('networkOf', () => {
  it.each([
    ['192.0.2.7', '192.0.2.7'],
    // A server that listens on IPv6 sees IPv4 callers like this. They are not one network.
    ['::ffff:192.0.2.7', '192.0.2.7'],
    ['::1', '0:0:0:0::/64'],
    // One household or one rented server usually has all addresses that start like this.
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:db8:1:2::9', '2001:db8:1:2::/64'],
    ['2001:db8::9', '2001:db8:0:0::/64'],
    ['2001:db8::2:3:4:5:6', '2001:db8:0:2::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['nonsense', 'nonsense'],
  ])('counts %s as %s', (address, network) => {
    expect(networkOf(address)).toBe(network);
  });
});
