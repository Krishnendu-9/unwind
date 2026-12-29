const MIN_LENGTH = 16;
const MIN_SURPRISES = 9;

/**
 * Says what is wrong with an access token, or nothing if it will do. This only finds the plainest
 * mistakes. No check can tell whether a token was really chosen at random.
 */
export function findTokenProblem(token: string): string | undefined {
  if (token.length < MIN_LENGTH) {
    return `needs at least ${MIN_LENGTH} characters`;
  }
  return countSurprises(token) < MIN_SURPRISES ? 'is easy to guess' : undefined;
}

/**
 * Counts the characters that don't follow from the one before. In `aaaa`, `1234` or the second half
 * of `secretsecret`, they do.
 */
function countSurprises(token: string): number {
  const pairs = new Set<string>();
  let surprises = 0;
  let previous = '';
  for (const char of token) {
    const pair = previous + char;
    const step = Math.abs(char.charCodeAt(0) - previous.charCodeAt(0));
    if (!(step <= 1) && !pairs.has(pair)) {
      surprises += 1;
    }
    pairs.add(pair);
    previous = char;
  }
  return surprises;
}
