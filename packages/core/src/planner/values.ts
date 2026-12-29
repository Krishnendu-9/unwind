/**
 * One value, as the JSON text PostgreSQL wrote for it: `12.50`, `"red"`, `null`.
 *
 * Values stay as text because JSON.parse turns every number into a double, and a double can't hold
 * a large id or an exact price.
 */
export type JsonText = string;

/** One row: column name to value. */
export type Cells = Readonly<Record<string, JsonText>>;

/**
 * Rewrites numbers in one form, so that `10.00` and `10` give the same text. Strings are skipped
 * with indexOf, because a regular expression that matches a whole one fails on many megabytes.
 */
export function canonical(value: JsonText): JsonText {
  if (value.startsWith('"') || !value.includes('.')) {
    return value;
  }
  let result = '';
  let position = 0;
  while (position < value.length) {
    const quote = value.indexOf('"', position);
    const start = quote === -1 ? value.length : quote;
    result += value
      .slice(position, start)
      .replace(/\.\d+/g, (fraction) => fraction.replace(/\.?0+$/, ''));
    position = quote === -1 ? start : endOfString(value, quote);
    result += value.slice(start, position);
  }
  return result;
}

/** The position after the string that starts at `start`. */
function endOfString(text: string, start: number): number {
  let quote = text.indexOf('"', start + 1);
  while (quote !== -1) {
    let backslashes = 0;
    while (text[quote - 1 - backslashes] === '\\') {
      backslashes += 1;
    }
    // After an odd number of them, the quote belongs to the text.
    if (backslashes % 2 === 0) {
      return quote + 1;
    }
    quote = text.indexOf('"', quote + 1);
  }
  return text.length;
}

/** Whether two values are equal the way PostgreSQL compares jsonb. A missing value equals nothing. */
export function sameValue(a: JsonText | undefined, b: JsonText | undefined): boolean {
  return a !== undefined && b !== undefined && canonical(a) === canonical(b);
}

/** Builds the JSON text of an object without passing its values through JavaScript numbers. */
export function toJsonObject(cells: Cells): JsonText {
  const fields = Object.entries(cells).map(([name, value]) => `${JSON.stringify(name)}: ${value}`);
  return `{${fields.join(', ')}}`;
}

interface Decimal {
  units: bigint;
  scale: number;
}

function parseDecimal(text: JsonText): Decimal | undefined {
  const match = /^(-?\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    return undefined;
  }
  const [, whole = '', fraction = ''] = match;
  return { units: BigInt(whole + fraction), scale: fraction.length };
}

function toScale(value: Decimal, scale: number): bigint {
  return value.units * 10n ** BigInt(scale - value.scale);
}

function formatDecimal(units: bigint, scale: number): string {
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, '0');
  const split = digits.length - scale;
  const fraction = scale > 0 ? `.${digits.slice(split)}` : '';
  return `${units < 0n ? '-' : ''}${digits.slice(0, split)}${fraction}`;
}

/** Exact `a - b`, or undefined if either value isn't a number. */
export function subtract(a: JsonText, b: JsonText): JsonText | undefined {
  const left = parseDecimal(a);
  const right = parseDecimal(b);
  if (!left || !right) {
    return undefined;
  }
  const scale = Math.max(left.scale, right.scale);
  return formatDecimal(toScale(left, scale) - toScale(right, scale), scale);
}

export function isNegative(value: JsonText): boolean {
  return value.startsWith('-');
}
