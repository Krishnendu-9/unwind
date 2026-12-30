import type { NewRule } from '@unwind/core';

/** Thrown when the command line, or a file named on it, can't be understood. */
export class UsageError extends Error {}

const UNITS = { m: 'minutes', h: 'hours', d: 'days', w: 'weeks' } as const;

/** Reads `30m`, `3h`, `30d` or `1w` and returns a PostgreSQL interval. */
export function parseDuration(text: string): string {
  const match = /^(\d{1,6})([mhdw])$/.exec(text);
  if (!match) {
    throw new UsageError(`'${text}' is not a length of time. Write it like 30m, 3h, 30d or 1w.`);
  }
  return `${match[1] ?? ''} ${UNITS[match[2] as keyof typeof UNITS]}`;
}

/** Reads a positive whole number. `what` names it in the error. */
export function parseId(text: string, what: string): number {
  const id = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(id) || id < 1) {
    throw new UsageError(
      `'${text}' is not a number of ${/^[aeiou]/.test(what) ? 'an' : 'a'} ${what}`,
    );
  }
  return id;
}

/** Splits `products.stock` or `public.products."Odd Name"`. The table is left for PostgreSQL to read. */
export function parseColumn(text: string): { table: string; column: string } {
  const match = /^(.+)\.("(?:[^"]|"")+"|[^".]+)$/.exec(text);
  const [, table, column] = match ?? [];
  if (table === undefined || column === undefined) {
    throw new UsageError(`'${text}' is not a column. Write it like products.stock.`);
  }
  return { table, column: readName(column) };
}

/** Reads a name the way SQL does: small letters, unless it is quoted. */
function readName(name: string): string {
  return name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name.toLowerCase();
}

type CopyRule = Omit<Extract<NewRule, { kind: 'copy' }>, 'kind' | 'createdBy'>;

/** Reads `orders.unit_price=products.price`, and optionally `via product_id` or `via a=b,c=d`. */
export function parseCopy(args: readonly string[]): CopyRule {
  const [copy = '', word, columns, ...rest] = args;
  // A doubled quote inside a name reads as the end of one quoted part and the start of the next.
  const sides = /^((?:"[^"]*"|[^"=])+)=(.+)$/.exec(copy);
  if (!sides || rest.length > 0 || (word !== undefined && (word !== 'via' || !columns))) {
    throw new UsageError('Write a copy rule like: orders.unit_price=products.price via product_id');
  }
  const target = parseColumn(sides[1] ?? '');
  const source = parseColumn(sides[2] ?? '');
  const rule = { ...target, sourceTable: source.table, sourceColumn: source.column };
  if (columns === undefined) {
    return rule;
  }
  const pairs = columns.split(',').map((pair) => pair.split('=').map(readName));
  if (pairs.every((pair) => pair.length === 1 && pair[0])) {
    return { ...rule, via: pairs.flat() };
  }
  if (pairs.every((pair) => pair.length === 2 && pair[0] && pair[1])) {
    return { ...rule, join: Object.fromEntries(pairs as [string, string][]) };
  }
  throw new UsageError(`'${columns}' must be like product_id, or like product_id=id`);
}

/** Reads the key of one row: `7`, or `order_id=1 line=2`. */
export function parseKey(args: readonly string[]): string | Record<string, string> {
  const [only] = args;
  if (args.length === 1 && only !== undefined && !only.includes('=')) {
    return only;
  }
  const pairs = args.map((arg) => /^([^=]+)=(.*)$/s.exec(arg));
  if (pairs.length === 0 || pairs.includes(null)) {
    throw new UsageError('Write the primary key like 7, or like order_id=1 line=2');
  }
  return Object.fromEntries(pairs.map((pair) => [pair?.[1] ?? '', pair?.[2] ?? '']));
}

/** Refuses arguments that a command doesn't take. */
export function noMore(args: readonly string[]): void {
  if (args.length > 0) {
    throw new UsageError(`Unexpected '${args.join(' ')}'`);
  }
}
