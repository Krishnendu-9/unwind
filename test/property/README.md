# Property tests

Each random history runs in two databases: once with a mistake, which Unwind then undoes, and once
without it. Afterwards the two are compared value by value.

| File                        | What it does                                                                                                                                                            |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `history.ts`                | The operations, and the generator of random histories                                                                                                                   |
| `world.ts`                  | Plays a history of the shop in one database. `stage.ts` has what both apps share                                                                                        |
| `strategies.ts`             | Unwind, and the two simpler tools it is compared with                                                                                                                   |
| `judge.ts`                  | Compares the two worlds and finds hidden errors                                                                                                                         |
| `counterfactual.test.ts`    | Part of `npm test`: random histories with a new seed each time, and histories with a known answer                                                                       |
| `net-changes.test.ts`       | Part of `npm test`: the planner and the database agree on each row, and only old rows come back                                                                         |
| `company/`                  | The same experiment for a company with 18 tables, with right, missing and wrong rules                                                                                   |
| `counterfactual.measure.ts` | `npm run measure`: 10,000 histories from a fixed seed, and 2,000 for each set of the company's rules. It takes about an hour. Writes the numbers into `docs/results.md` |

When a random history fails, the output shows the shortest version of it that still fails, and the
seed. To repeat the run in PowerShell, set the seed first:

```
$env:UNWIND_SEED = 12345; npm run test:property
```

The number to use is the one after "seed" in the line that counts the histories.
