# Results

Everything here was measured on real PostgreSQL 16, with the made-up demo shop. The numbers in the
tables are written by the program that measures them. To repeat the run, use `npm run measure`.

## Does an undo give the data you would have had without the mistake?

**How it was tested.** A program makes up a random day in a shop: prices change, stock is sold,
orders are placed, customers sign up and leave. One of those actions is the mistake. The day is
played in two databases, once with the mistake and once without it. In the first one the mistake is
then undone, and every question gets its default answer, "keep". At the end the two databases are
compared value by value.

**Hidden error:** a value that is wrong, and that nobody was asked about. A note or a warning in the
preview doesn't count as asking.

**The tools compared:**

- **Unwind**, with the demo shop's rules approved.
- **Row conflict** puts old values back, but leaves out any row that a later action touched, and
  reports that row. Several existing tools use this idea. This is our own small version of it, not a
  test of any product.
- **Naive** puts every old value back.

<!-- counterfactual:start -->

Random histories: 10,000, from seed 20261228. In 3,489 of them the
operation picked as the mistake was refused or changed nothing, so there was nothing to undo. That
leaves **6,511**, of which 6,511 are different from each other.

### Later actions had the same outcome: 5,939 histories

|                                        | Unwind        | Row conflict  | Naive         |
| -------------------------------------- | ------------- | ------------- | ------------- |
| Histories with a hidden error          | 0 (0.0%)      | 305 (5.1%)    | 2,003 (33.7%) |
| Histories put right without a question | 4,252 (71.6%) | 2,311 (38.9%) | 3,935 (66.3%) |
| Questions asked                        | 2,326         | 4,118         | 2             |
| Questions that were not needed         | 909 (39.1%)   | 850 (20.6%)   | 1 (50.0%)     |

### The mistake decided whether a later action succeeded: 572 histories

|                                        | Unwind      | Row conflict | Naive       |
| -------------------------------------- | ----------- | ------------ | ----------- |
| Histories with a hidden error          | 482 (84.3%) | 441 (77.1%)  | 494 (86.4%) |
| Histories put right without a question | 51 (8.9%)   | 1 (0.2%)     | 77 (13.5%)  |
| Questions asked                        | 296         | 345          | 105         |
| Questions that were not needed         | 23 (7.8%)   | 96 (27.8%)   | 4 (3.8%)    |

### By kind of mistake

| Mistake           | Same outcome | Different outcome |
| ----------------- | ------------ | ----------------- |
| `bulkSetPrice`    | 1,494        | 0                 |
| `createCustomer`  | 348          | 208               |
| `deleteCustomer`  | 256          | 154               |
| `discountOrders`  | 330          | 0                 |
| `editDescription` | 284          | 0                 |
| `placeOrder`      | 675          | 64                |
| `restock`         | 740          | 80                |
| `sell`            | 798          | 66                |
| `setPrice`        | 1,014        | 0                 |

<!-- counterfactual:end -->

### What this does and doesn't show

- **The second group is a real limit.** If the mistake deleted a customer and their next order was
  refused, that order was never saved, so no undo can bring it back. The share there is out of the
  histories where this happened, not out of all of them. Unwind is no better than the others here,
  and it had hidden errors more often than row conflict.
- **Unwind asks fewer questions than row conflict, but more of them turn out to be unnecessary.** A
  common reason is that someone typed in a new price after the mistake. The log can't tell that from
  a price worked out from the wrong one, so Unwind asks.
- **A question isn't a right answer.** "Keep" leaves the wrong value in place until a person decides.
- **No hidden errors in a random test isn't a proof.** It covers these operations, in histories of up
  to 16 actions, one at a time. Actions at the same moment have their own
  tests, in `test/concurrency`.
- **The rules were right.** Without the rule that orders copy the price, Unwind wouldn't have asked
  about orders.
- **Nobody typed in a counted total.** The stock rule assumes that changes add or subtract. If someone
  counts the shelf and types in the number, the undo gets it wrong, with only a warning. A separate
  test shows this.
- **Columns under an ignore rule**, such as `updated_at`, aren't compared.
