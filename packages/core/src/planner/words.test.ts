import { describe, expect, it } from 'vitest';
import { plain } from './words.js';

describe('plain', () => {
  it.each([
    ['public.order_items', 'order items'],
    ['unit_price', 'unit price'],
    ['public."Odd.Name"', 'Odd.Name'],
    ['"odd schema"."say ""hi"""', 'say "hi"'],
    ['price in "$"', 'price in "$"'],
  ])('shows %s as %s', (name, words) => {
    expect(plain(name)).toBe(words);
  });

  it.each(['"', 'a'])('reads a very long name made of %s once', (letter) => {
    const name = `${letter.repeat(100_000)}.`;
    const began = performance.now();
    expect(plain(name)).toBe(name);
    expect(performance.now() - began).toBeLessThan(500);
  });
});
