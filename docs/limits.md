# Limits

What Unwind cannot see or does not support. This list grows as each part is built.

## What an undo can't do

- Undo several actions at once. Undo them one at a time, the newest first.
- Reverse anything outside the database, such as an email, a payment or a parcel. An `external` rule makes the preview say so.
- Work on databases other than PostgreSQL 16 or newer. Only 16 is tested.

## Tables that can't be tracked

- Tables without a primary key.
- Partitioned tables, and tables that use inheritance.
- Views, temporary tables and foreign tables.

`track` refuses these with an explanation.

## Changes that aren't captured

- `TRUNCATE`. It is blocked on tracked tables. If you allow it for a table, Unwind records that it happened but not which rows were lost.
- Changes made while triggers are switched off. A superuser or the table's owner can do this, so the app should connect as neither.
- Rows that arrive through logical replication, because PostgreSQL doesn't fire ordinary triggers for them.
- Values rewritten by a schema change, such as `ALTER COLUMN ... TYPE ... USING`. Unwind records that the table changed, not the old values.

## Schema changes

- Dropping a column or changing its type on a tracked table needs `runMigration`. PostgreSQL refuses it otherwise.
- On servers that don't allow event triggers, a changed table is noticed by comparing layouts. After a schema change, run `track` again or use `runMigration`.

## Copying a database

- After restoring a dump on another server, run `track` again for each table. Until then, writes to those tables fail with an error.

## What a preview can't know

- Actions that never happened because of the mistake. If a customer was deleted and their next order was refused, that order was never saved. [Results](results.md) shows how often this left something wrong in random tests. If the app reports refusals, the preview names them, but an undo still can't bring them back.
- Actions that only succeeded because of the mistake, such as a sale from stock that was entered by mistake. They stay, and nothing warns about them.
- Whether the mistake really caused a refusal. The warning only means that both involve the same row.
- Refusals that the app doesn't report, or that name another row. An app that looks a customer up by email and finds nobody may not know which row is missing.
- Whether a later change to a counter added an amount or typed in a new total. Unwind assumes it added or subtracted, and says so.
- Copies that no rule describes. The preview names the changed columns that no rule mentions.
- Copies whose own primary key was changed afterwards.
- What the right value is when a later change brought the old value back. The preview asks a person to check, but has nothing to suggest.
- Values worked out by a formula, such as a total, unless a rule covers them.
- Which columns someone really meant to change, if the app writes every column each time it saves a row. Many ORMs can do that. Unwind then asks more often than it has to.
- Whether an expression index, a partial unique index, an exclusion constraint or a check constraint would refuse an old value. The first three are named in the preview. If any constraint is broken, the undo stops without changing anything.

## Suggested rules

- A suggestion can be wrong or missing. Unwind checks that the tables, columns and types fit, but only a person can tell whether a rule is true.
- The model sees names, types and keys. If names say little, or code outside the database fills a column in an unusual way, it can only guess.
- It only looks for copies and counters. `ignore` and `external` rules, and the minimum of a counter, have to be added by hand.
- It was tested with schemas of up to seven tables. For a large database, name a few related tables at a time.
- Names of tables and columns leave your computer. If they are secret, don't use it.
- An approved or rejected rule isn't suggested again, but one that was approved can be out of date after the app changes. Nothing notices that.

## Cost

- Every change to a tracked table takes longer, and the log grows with it. Statements that change many rows are affected most. [Results](results.md#what-does-it-cost) has measurements. Track the tables that matter, not all of them.

## The web page

- There is one access token, and whoever has it can undo anything. The name typed next to it is logged, but not checked.
- It has no HTTPS of its own. If other computers should reach it, put a server with HTTPS in front of it.
- One answer counts for all rows of a question. To answer for single rows, use `unwind plan --save`.
- It shows at most 200 rows for each line and says how many there are. `unwind plan --expand` shows all.
- Names of rows are taken from common columns such as `name` or `email`. A row without one is named after the rows it points to, such as an order's customer and product. If they have no name either, it shows its key.
- Some warnings use the database's own names for tables and columns, and may need a developer to explain them.
- It can't track tables or manage rules. The command line does both, and the API manages rules.

## Removing data from the log

- An action that was deleted with `prune` can't be undone. Nor can anything that `forget` erased.
- `prune` can't see transactions that are still open. If one stays open longer than the age you give, a later change to the same row as a mistake could already be gone when it commits. Choose an age well above your longest transaction. Less than an hour isn't allowed.
- `forget` works on one row. It names other tables whose logged rows belong to it, but doesn't erase those.
- `forget` can't clean descriptions of actions or the names of the people who did them, so don't put personal data in descriptions.
- If the row still exists, its data is recorded again when it changes or is deleted. Delete it first, then use `forget`.
- Erased data can stay in the database's files until PostgreSQL cleans them up (`VACUUM`), and stays in its write-ahead log and in backups for as long as you keep those.

## While an undo runs

- An app that read a wrong value before the undo can still save it afterwards. Preview the same action again to list such copies.
- App triggers run. If one changes a value that the undo wrote, the undo stops and changes nothing. If one changes other tracked rows, the undo reports it.
- The rows involved are locked until the undo finishes, so the app may have to wait. For a large undo that can be several seconds. [Results](results.md#what-does-it-cost) shows how long.
- If the rows stay busy for 5 seconds, the undo gives up without changing anything. The time can be changed.
- New orders that copied the wrong price after the preview don't stop the undo, but they aren't corrected either. The result lists them, and they need checking by hand.
- If three or more transactions wait for each other in a circle, PostgreSQL could still cancel the app's work instead of the undo. We expect this to be very rare.
- App transactions that run at `repeatable read` or `serializable` can fail with a serialization error if the undo changes their rows. That is normal at those levels, and the app should retry.
- `json` columns get back the same data, but not the same spacing or key order. `jsonb` columns aren't affected.
- PostgreSQL never lets an update choose the value of a `GENERATED ALWAYS AS IDENTITY` column, so a changed key of that kind can't be restored.
