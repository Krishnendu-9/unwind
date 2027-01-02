# Results

Everything here was measured on real PostgreSQL 16, with made-up data. The numbers in the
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

## Does it work in a larger database?

The shop has three tables, and its rules were right. So we made up a second app: a wholesale company
with 18 tables. It has keys of two columns, tables that point to themselves, prices of their own for
some customers, totals that are calculated, and people who count a shelf and type in the number. The
experiment is the same. Every history is played with three sets of rules:

- **Right rules**: four counters and five copies, as a careful person would add them.
- **No rules**: nobody took the time. Only `updated_at` is ignored.
- **Wrong rules**: a price taken for a counter, and price and cost mixed up in three copies.

<!-- company:start -->

Random histories: 2,000, from seed 20261230. The mistake changed something in
1,452 of them. In 1,279 of these, every later action had the same outcome with and
without the mistake. The table is about those. In the other 173, Unwind with right rules had a
hidden error in 165.

|                     | With a hidden error | Right without a question | Questions | Not needed  |
| ------------------- | ------------------- | ------------------------ | --------- | ----------- |
| Unwind, right rules | 18 (1.4%)           | 1,047 (81.9%)            | 359       | 138 (38.4%) |
| Unwind, no rules    | 135 (10.6%)         | 891 (69.7%)              | 352       | 94 (26.7%)  |
| Unwind, wrong rules | 174 (13.6%)         | 1,035 (80.9%)            | 279       | 252 (90.3%) |
| Row conflict        | 135 (10.6%)         | 792 (61.9%)              | 486       | 114 (23.5%) |
| Naive               | 308 (24.1%)         | 951 (74.4%)              | 40        | 22 (55.0%)  |

What was missed with the right rules:

| Wrong value                    | Histories | After these mistakes                           |
| ------------------------------ | --------- | ---------------------------------------------- |
| `stock_levels.on_hand`         | 7         | `moveStock` 4, `shipOrder` 2, `receiveGoods` 1 |
| `sales_order_lines.unit_price` | 5         | `setListPrice` 5                               |
| `sales_orders.region_id`       | 4         | `moveCustomer` 4                               |
| `sales_orders.tax_rate`        | 4         | `moveCustomer` 4                               |
| `customers.account_manager_id` | 2         | `staffLeaves` 2                                |

And without rules:

| Wrong value                      | Histories | After these mistakes                               |
| -------------------------------- | --------- | -------------------------------------------------- |
| `sales_order_lines.unit_price`   | 84        | `bulkSetPrice` 51, `setPrice` 28, `setListPrice` 5 |
| `sales_order_lines.unit_cost`    | 21        | `setCost` 21                                       |
| `sales_orders.payment_days`      | 13        | `setPaymentDays` 13                                |
| `sales_orders.tax_rate`          | 12        | `setTaxRate` 8, `moveCustomer` 4                   |
| `sales_orders.region_id`         | 4         | `moveCustomer` 4                                   |
| `purchase_order_lines.unit_cost` | 3         | `setCost` 3                                        |
| `customers.account_manager_id`   | 2         | `staffLeaves` 2                                    |

<!-- company:end -->

**What this shows:**

- **It isn't perfect with good rules either.** We played the 18 histories with a hidden error again, and
  each has one of four causes:
  - In 7, someone counted a shelf and typed in the number while it was wrong. The rule says that the
    column is only counted up and down. The preview warns about exactly that, but doesn't know that
    it happened.
  - In 5, the wrong price was on a customer's own price list. An order line doesn't say which list it
    used, so no rule can follow it.
  - In 4, a customer had been moved to another region, and their next order copied the region and its
    tax rate. We had overlooked the rule for the region. For the tax rate, no rule is possible.
  - In 2, the person who looks after new customers had been deleted, so a new customer got the next one.
- **Without rules, it hides as many errors as a tool that only skips rows that were touched later.** Both
  missed something in 135 histories. The rules are what finds copied values.
- **Wrong rules are worse than none.** They hid more errors, and nine out of ten of the questions weren't
  needed.
- **If the mistake decided whether something else succeeded, an undo rarely gives the right result.** That
  is the same as in the shop.
- We made up this company too. A real one can have other gaps.

## Does it work with an app that somebody else wrote?

The shop and the company were made up for these tests, so they could be too easy. We also tried
[Miniflux](https://github.com/miniflux/v2) 2.3.7, a feed reader that many people host for themselves. It
ran from its official image, with its own 14 tables and without any change for Unwind. All mistakes were
made, and all results read, through the app's own API. The articles were made up. Seven tables were
tracked, and one rule was added: ignore `entries.changed_at`, the time of the last change.

| Mistake in the app                     | After the undo                                                                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Everything marked as read              | Unread again, without a question. What had been read before stays read. A star and an article that came later are still there. |
| A category deleted, and with it a feed | The category, the feed, its articles and their attachments are back, and the app goes on with them.                            |
| A feed deleted, and then its category  | The feed alone is refused and nothing changes. After the category is back, the feed can be too.                                |

Without the rule, the first undo asked one question that nobody needs: about the time of the last change
of the article with the star. An app that isn't told about Unwind has another disadvantage. The list of
actions can't say who did something or what it was called, only when it was and what changed.

These are three situations in one app, so they show that it can work, and not how often it does. They run
with every change to Unwind, in [real-app.test.ts](../test/integration/real-app.test.ts).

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

| Work           | At the same time | Per second, off     | Per second, on      | Change | Typical time    | Slowest 1%        |
| -------------- | ---------------- | ------------------- | ------------------- | ------ | --------------- | ----------------- |
| Sell one item  | 1                | 696 (687–764)       | 473 (421–627)       | −32%   | 1.4 ms → 1.8 ms | 3.3 ms → 4.3 ms   |
| Sell one item  | 8                | 3,315 (3,179–3,841) | 1,916 (1,893–2,675) | −42%   | 2.2 ms → 3.5 ms | 4.9 ms → 9.0 ms   |
| Place an order | 1                | 627 (583–648)       | 399 (370–411)       | −36%   | 1.5 ms → 2.4 ms | 3.3 ms → 4.9 ms   |
| Place an order | 8                | 2,657 (356–2,882)   | 1,190 (130–1,603)   | −55%   | 2.6 ms → 5.4 ms | 98.4 ms → 29.7 ms |

### One statement that changes 10,000 rows

| Tracking off | Tracking on | Change | Extra time for each row |
| ------------ | ----------- | ------ | ----------------------- |
| 67.7 ms      | 1.2 s       | 18×    | 115 µs                  |

### Size of the log

| Changes                     | For each changed row | For a million changed rows |
| --------------------------- | -------------------- | -------------------------- |
| One row in each transaction | 933 bytes            | 933 MB                     |
| Many rows in one statement  | 657 bytes            | 657 MB                     |

Measured with 100,000 rows each, and calculated for a million.

### Undoing a wrong price

| Products | Orders that copied it | Read the log | Decide  | Undo everything | Longest wait for a sale |
| -------- | --------------------- | ------------ | ------- | --------------- | ----------------------- |
| 100      | 200                   | 104 ms       | 5.9 ms  | 398 ms          | 231 ms                  |
| 1,000    | 2,000                 | 465 ms       | 32.8 ms | 2.2 s           | 1.2 s                   |
| 10,000   | 20,000                | 2.7 s        | 340 ms  | 17.3 s          | 9.6 s                   |

The log held 343,071 other entries before this.

<!-- cost:end -->

### What this means

- **Small transactions get slower, but stay quick.** Each took 0.4 to 2.8 ms longer here. The server
  handled 32% to 55% fewer of them. Earlier full runs gave 31% to 44%, 37% to 52%, 46% to 56% and 17% to
  45%, although recording works almost the same, so take these as rough sizes. With eight orders at the same
  time, one run stood still for a while, also without tracking, so the slowest 1% there says nothing.
- **Large changes pay the most.** Tracking adds 0.1 to 0.2 milliseconds for each changed row.
  A nightly job that rewrites a whole table becomes many times slower.
- **The log grows by roughly 1 GB for a million changes to this shop's products.** Each entry holds the
  whole row before and after, so wide rows need more. `unwind prune` deletes old entries.
- **A preview of a very large mistake takes seconds**, and changes nothing meanwhile.
- **While an undo writes, other changes to the same rows wait.** For 30,000 rows that was about 10
  seconds. Rows that aren't part of the undo aren't locked.
- **The security checks made undoing slower.** The database now compares every undo with its own log
  before it accepts it. We ran the version from before these checks once, side by side. An undo of 300 rows
  then took about twice as long with them, and one of 30,000 rows about a third longer. Since then, they
  ask about foreign code once for all tables, and that made the times 21% to 32% shorter when
  we measured it. We didn't run the oldest version again. For tracking, we saw no clear difference.
- **The computer was also doing other work.** Compare off with on, rather than reading the numbers as
  what your server will do. Rows here are small, and the tables fit in memory.

## What if the log is very large?

**How it was measured.** The same shop, with a log that was filled as if orders had come in evenly for
100 days: each one takes four products from the stock, so it has five entries. Then the usual things are
done, once each, in a small log and in a very large one. To repeat it, use `npm run scale`.

<!-- scale:start -->

Measured on PostgreSQL 16.16 with its default settings, in Docker with 4 processors of a 12th Gen Intel(R) Core(TM) i5-12450H, and Node 26.15.1.

|                                                         | 100,000 entries | 10,000,000 entries |
| ------------------------------------------------------- | --------------- | ------------------ |
| Size of the log, with its indexes                       | 78 MB           | 6.7 GB             |
| List the newest 50 actions                              | 10.6 ms         | 27.5 ms            |
| List one person's newest 50                             | 7.9 ms          | 33.8 ms            |
| The first page of an account that may see none of them  | 109 ms          | 229 ms             |
| Preview an action from the middle                       | 89.6 ms         | 1.3 s              |
| Preview a wrong price for 100 products, with 100 orders | 82.5 ms         | 123 ms             |
| Undo it                                                 | 396 ms          | 660 ms             |
| Seal the whole log for the first time                   | 5.9 s           | 423.4 s            |
| Seal what is new                                        | 38.4 ms         | 636 ms             |
| Check all seals                                         | 4.0 s           | 355.2 s            |
| Delete the oldest tenth                                 | 765 ms          | 56.0 s             |
| The longest transaction of that                         | 745 ms          | 4.1 s              |

<!-- scale:end -->

**What this means.**

- **Previews and undos depend on what came after the mistake,** not on how old the log is. The preview from the
  middle was the first to read that part from the disk.
- **Sealing and checking everything takes minutes,** and grows with the log. What is new since the last seal
  takes less than a second, so run `unwind seal` often from the start.
- **Deleting goes in steps.** All of it took a minute, but no single transaction more than about four seconds.

**What it doesn't say.**

- **Another program was running** during the first rows of the large log, up to and including the undo. They
  are rather too slow than too fast. Everything was measured once.
- **Whether recording gets slower.** In this run, placing orders was four times as slow with the large log. We
  left that out of the table, because we can't tell how much of it came from the other program. Some of it may
  be real: the indexes no longer fit in the memory that PostgreSQL uses by default. Measure it on your own
  server if your log gets this large.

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
