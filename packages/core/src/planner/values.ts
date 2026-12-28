/**
 * One value, as the JSON text PostgreSQL wrote for it: `12.50`, `"red"`, `null`.
 *
 * Values stay as text because JSON.parse turns every number into a double, and a double can't hold
 * a large id or an exact price.
 */
export type JsonText = string;

/** One row: column name to value. */
export type Cells = Readonly<Record<string, JsonText>>;

const STRING_OR_NUMBER = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?/g;

/** Rewrites numbers in one form, so that `10.00` and `10` give the same text. */
export function canonical(value: JsonText): JsonText {
  return value.replace(STRING_OR_NUMBER, (token) =>
    token.startsWith('"') || !token.includes('.') ? token : token.replace(/\.?0+$/, ''),
  );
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
