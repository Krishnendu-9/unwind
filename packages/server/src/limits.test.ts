import { describe, expect, it } from 'vitest';
import { Limiter, MAX_CALLERS, networkOf, WINDOW_SECONDS } from './limits.js';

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

  it('can take an attempt back', () => {
    const limiter = new Limiter(2, () => 0);
    limiter.count('a');
    limiter.count('a');
    limiter.takeBack('a');
    expect(limiter.secondsToWait('a')).toBe(0);
    limiter.takeBack('a');
    expect(limiter.size).toBe(0);
    limiter.takeBack('a');
    expect(limiter.count('a')).toBe(1);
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
