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

### Unwind's warning about refused attempts

The made-up shop reports each refusal. The preview then warns if one involves the mistake's rows.

|                                          | Same outcome | Different outcome |
| ---------------------------------------- | ------------ | ----------------- |
| Warned, out of all histories             | 561 (9.4%)   | 347 (60.7%)       |
| Warned, out of those with a hidden error | 0            | 321 (66.6%)       |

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
- **The warning about refused attempts finds one half of that limit.** We looked closer at a smaller
  sample of 2,400 histories. Where the mistake caused a refusal and the undo missed something, 69 of
  70 previews warned. Most of the others were the opposite case: the mistake let something succeed
  that should have been refused, such as a sale from stock that wasn't there. Nothing was refused,
  so there is nothing to warn about.
- **Many of these warnings are false alarms.** 561 of the 908 came where the same things would have
  been refused without the mistake. The warning says that the mistake may be the reason, not that it
  is. It never counts as a question here.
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

## What does it cost?

**How it was measured.** Two databases hold the same shop with 10,000 products. Unwind tracks one of
them. The small transactions are run by PostgreSQL's own tool, `pgbench`, and the two databases take
turns, five times each. The tables show the middle result, with the lowest and highest in brackets.
The server waits for the disk after every transaction, as it normally does.

For the undo, someone sets a wrong price for many products and orders copy it. The preview reads the
log and decides. The undo then corrects every product and every order. Meanwhile someone keeps
selling the same products, one after another.

To repeat it, use `npm run bench`. It takes about five minutes.

<!-- cost:start -->

Measured on PostgreSQL 16.16 with its default settings, in Docker with 4 processors of a 12th Gen Intel(R) Core(TM) i5-12450H, and Node 26.15.1.

### Small transactions

| Work           | At the same time | Per second, off     | Per second, on      | Change | Typical time    | Slowest 1%       |
| -------------- | ---------------- | ------------------- | ------------------- | ------ | --------------- | ---------------- |
| Sell one item  | 1                | 659 (499–759)       | 415 (354–505)       | −37%   | 1.4 ms → 2.1 ms | 3.8 ms → 5.2 ms  |
| Sell one item  | 8                | 2,771 (1,968–2,898) | 1,527 (1,365–1,943) | −45%   | 2.8 ms → 4.5 ms | 7.1 ms → 12.9 ms |
| Place an order | 1                | 596 (541–614)       | 375 (351–401)       | −37%   | 1.6 ms → 2.5 ms | 3.4 ms → 5.5 ms  |
| Place an order | 8                | 2,552 (2,239–2,681) | 1,215 (902–1,350)   | −52%   | 2.8 ms → 6.0 ms | 7.4 ms → 17.2 ms |

### One statement that changes 10,000 rows

| Tracking off | Tracking on | Change | Extra time for each row |
| ------------ | ----------- | ------ | ----------------------- |
| 93.1 ms      | 1.7 s       | 18×    | 162 µs                  |

### Size of the log

| Changes                     | For each changed row | For a million changed rows |
| --------------------------- | -------------------- | -------------------------- |
| One row in each transaction | 932 bytes            | 932 MB                     |
| Many rows in one statement  | 655 bytes            | 655 MB                     |

Measured with 100,000 rows each, and calculated for a million.

### Undoing a wrong price

| Products | Orders that copied it | Read the log | Decide  | Undo everything | Longest wait for a sale |
| -------- | --------------------- | ------------ | ------- | --------------- | ----------------------- |
| 100      | 200                   | 87.6 ms      | 4.0 ms  | 447 ms          | 206 ms                  |
| 1,000    | 2,000                 | 638 ms       | 51.7 ms | 3.4 s           | 2.0 s                   |
| 10,000   | 20,000                | 2.9 s        | 398 ms  | 22.6 s          | 13.2 s                  |

The log held 338,165 other entries before this.

<!-- cost:end -->

### What this means

- **Small transactions get slower, but stay quick.** Each took 0.7 to 3.2 ms longer here. The server
  handled 37% to 52% fewer of them. A full run just before this one gave 46% to 56%, and an
  earlier one 17% to 45%, so take these as rough sizes.
- **Large changes pay the most.** Tracking adds 0.1 to 0.2 milliseconds for each changed row.
  A nightly job that rewrites a whole table becomes many times slower.
- **The log grows by roughly 1 GB for a million changes to this shop's products.** Each entry holds the
  whole row before and after, so wide rows need more. `unwind prune` deletes old entries.
- **A preview of a very large mistake takes seconds**, and changes nothing meanwhile.
- **While an undo writes, other changes to the same rows wait.** For 30,000 rows that was about 13
  seconds. Rows that aren't part of the undo aren't locked.
- **The security checks made undoing slower.** The database now compares every undo with its own log
  before it accepts it. We ran the version from before these checks once on the same morning. It undid
  300 rows in 220 ms, 3,000 rows in 1.8 seconds and 30,000 rows in 17.0 seconds. So a small undo now
  takes about twice as long, and a very large one about a third longer. For tracking, we saw no clear
  difference.
- **The computer was also doing other work.** Compare off with on, rather than reading the numbers as
  what your server will do. Rows here are small, and the tables fit in memory.

## Can an AI find the copies and counters?

Unwind has to be told which columns are copies and which are counters. This test asks an AI model to
find them in ten made-up schemas with 30 such links, from names and types alone. The pass marks were
committed before the run and are in [the test's description](../test/links/README.md). The result is the
command `unwind rules suggest`, which asks the same question.

<!-- links:start -->

Asked `gemini-helium` on 2026-12-29. Found **30 of 30**, with **0 wrong** suggestions.
**Outcome: AI may suggest rules, and a person approves them.**

| Schema    | Found | Missed | Wrong |
| --------- | ----- | ------ | ----- |
| bookshop  | 3     | 0      | 0     |
| hotel     | 3     | 0      | 0     |
| agency    | 3     | 0      | 0     |
| bank      | 4     | 0      | 0     |
| warehouse | 3     | 0      | 0     |
| forum     | 4     | 0      | 0     |
| clinic    | 3     | 0      | 0     |
| weather   | 0     | 0      | 0     |
| tickets   | 3     | 0      | 0     |
| ledger    | 4     | 0      | 0     |

<!-- links:end -->
