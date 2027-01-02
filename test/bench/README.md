# Benchmarks

What tracking and undoing cost. `npm run bench` measures it on a PostgreSQL 16 container of its own,
with normal settings, and writes the numbers into [the results](../../docs/results.md#what-does-it-cost).
It needs Docker and takes about five minutes.

| File                                 | What it measures                                                           |
| ------------------------------------ | -------------------------------------------------------------------------- |
| [writes.ts](writes.ts)               | Small transactions and one large statement, with tracking off and on       |
| [undo.ts](undo.ts)                   | Undoing a wrong price that orders have copied, while someone keeps selling |
| [scale.measure.ts](scale.measure.ts) | Another run, with ten million entries in the log (`npm run scale`)         |
| [cost.measure.ts](cost.measure.ts)   | The run itself                                                             |

`npm test` only checks the arithmetic, in `numbers.test.ts`.
