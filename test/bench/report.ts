import { change, size, time } from './numbers.js';
import type { UndoResult } from './undo.js';
import type { LogSize, Speed, WriteResult } from './writes.js';

export interface CostResults {
  machine: string;
  writes: WriteResult[];
  bulk: { rows: number; off: number; on: number };
  log: LogSize;
  undos: UndoResult[];
  /** Log entries that were already there when the undos were measured. */
  logEntries: number;
}

const NAMES = { sell: 'Sell one item', order: 'Place an order' } as const;
const whole = (n: number): string => Math.round(n).toLocaleString('en-US');
const rate = ({ perSecond, range: [low, high] }: Speed): string =>
  `${whole(perSecond)} (${whole(low)}–${whole(high)})`;

/** Writes the measured costs as the Markdown that goes into docs/results.md. */
export function report({ machine, writes, bulk, log, undos, logEntries }: CostResults): string {
  const perRow = (1_000 * (bulk.on - bulk.off)) / bulk.rows;
  return `Measured on ${machine}.

### Small transactions

| Work | At the same time | Per second, off | Per second, on | Change | Typical time | Slowest 1% |
| --- | --- | --- | --- | --- | --- | --- |
${writes
  .map(
    ({ work, clients, off, on }) =>
      `| ${NAMES[work]} | ${clients} | ${rate(off)} | ${rate(on)} | ${change(off.perSecond, on.perSecond)} | ${time(off.typical)} → ${time(on.typical)} | ${time(off.slow)} → ${time(on.slow)} |`,
  )
  .join('\n')}

### One statement that changes ${whole(bulk.rows)} rows

| Tracking off | Tracking on | Change | Extra time for each row |
| --- | --- | --- | --- |
| ${time(bulk.off)} | ${time(bulk.on)} | ${change(bulk.off, bulk.on)} | ${Math.round(perRow)} µs |

### Size of the log

| Changes | For each changed row | For a million changed rows |
| --- | --- | --- |
| One row in each transaction | ${size(log.single)} | ${size(log.single * 1e6)} |
| Many rows in one statement | ${size(log.bulk)} | ${size(log.bulk * 1e6)} |

Measured with ${whole(log.rows)} rows each, and calculated for a million.

### Undoing a wrong price

| Products | Orders that copied it | Read the log | Decide | Undo everything | Longest wait for a sale |
| --- | --- | --- | --- | --- | --- |
${undos
  .map(
    (undo) =>
      `| ${whole(undo.products)} | ${whole(undo.orders)} | ${time(undo.read)} | ${time(undo.plan)} | ${time(undo.apply)} | ${time(undo.wait)} |`,
  )
  .join('\n')}

The log held ${whole(logEntries)} other entries before this.`;
}
