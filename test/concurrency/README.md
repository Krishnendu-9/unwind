# Concurrency tests

Several connections use the shop at the same time, on real PostgreSQL.

| File                | What it checks                                                                  |
| ------------------- | ------------------------------------------------------------------------------- |
| `ordering.test.ts`  | For one row, the order of the log is the real order                             |
| `apply.test.ts`     | Planned situations: each test stops the undo at a chosen moment                 |
| `patience.test.ts`  | How long an undo waits while others may be waiting for it                       |
| `busy-shop.test.ts` | Five people work at random while two mistakes are undone, and nothing gets lost |

The busy shop is different in every run and can't be repeated exactly. If it fails, look for the
cause and add a planned test for it. Running it again until it passes hides a real problem.
