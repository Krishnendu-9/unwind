# Limits

What Unwind cannot see or does not support. This list grows as each part is built.

## What an undo can't do

- Undo several actions at once. Undo them one at a time, the newest first.
- Reverse anything outside the database, such as an email, a payment or a parcel. An `external` rule makes the preview say so.
- Work on databases other than PostgreSQL 16 or newer. It is tested on 16, 17 and 18.

## Tables that can't be tracked

- Tables without a primary key.
- Partitioned tables, and tables that use inheritance.
- Views, temporary tables and foreign tables.

`track` refuses these with an explanation.

## Changes that aren't captured

- `TRUNCATE`. It is blocked on tracked tables. If you allow it for a table, Unwind records that it happened but not which rows were lost.
- Changes made while triggers are switched off. A superuser or the table's owner can do this, so the app should connect as neither.
- Rows that arrive through logical replication, because PostgreSQL doesn't fire ordinary triggers for them.
- Values in a `json` column that `jsonb` can't hold, such as `"\u0000"`. The app can save them. The log names the column, and an undo can't put the value back.
- Values that a `redact` rule keeps out. See [below](#keeping-secrets-out-of-the-log).
- Values of virtual generated columns, which PostgreSQL 18 introduced. PostgreSQL doesn't tell triggers what they are. An undo doesn't need them, because PostgreSQL works them out again, but a `copy` or `counter` rule can't use one. Make the column `STORED` if values are copied from it.
- Values rewritten by a schema change, such as `ALTER COLUMN ... TYPE ... USING`. Unwind records that the table changed, not the old values.

## Who did it

- The name and the description of an action come from the app, which can write anything there. Only the database user is certain. If the whole app shares one user, or connects through a pooler, that says which app it was and not which person.
- Actions from before Unwind recorded the database user don't have one.

## Row-level security

- If row-level security can hide rows of a table from the user who undoes, Unwind refuses with an explanation. It accepts `BYPASSRLS`, or a policy with exactly `using (true)` for reading and updating. It can't judge any other policy, even one that would show every row. `unwind doctor` lists the tables.

## Code of the app

- An undo is refused if it would run code of someone with fewer rights that nobody has approved. `unwind doctor` lists such code. It covers triggers, constraints, defaults, indexes, rules, policies, domains, operators and casts.
- `unwind trust` shows characters that can't be seen, but letters of different alphabets can look the same. Read code from someone you don't trust in an editor that marks them.
- An approval covers one function, not the others that it calls by name. Whoever approves it has to read those too. They can be replaced later without a new approval.
- If an approved trigger changes another table, code on that table is only noticed afterwards, and everything is rolled back. That can't reverse what the code did outside the database. The same goes for a function that is replaced at the very moment of the undo. For tables that aren't tracked, it isn't noticed at all.
- Whoever undoes shouldn't have more rights than needed. Never let Unwind connect as a superuser.
- If the app defines its own cast to `json` for a type, columns of that type aren't recorded, because the cast would run with the rights of the log's owner. The log names them.

## Keeping secrets out of the log

- An undo can't put back a value that a `redact` rule kept out. The preview names the column. A deleted row can only come back without the value, and not at all if the column is `NOT NULL` without a default.
- Undoing an insert deletes the row, and with it the only copy of such a value. The preview warns about that.
- The rule works for new changes. `unwind scrub` takes the values out of older entries. Transactions that were open when the rule was added can still log a value, so run it again once they have ended.
- Keys, links between tables, counters and copied values can't be redacted, because an undo needs them. If a redacted column becomes part of the primary key later, it is recorded.
- The rule follows a renamed column or table while the table is tracked. Older entries keep the old name, so `scrub` has to be run for that name too.
- Without event triggers, a column that is dropped and created again under the same name is recorded until `unwind track` is run again.
- Until PostgreSQL cleans up, scrubbed values can still be in its files, as [below](#removing-data-from-the-log).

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
- Refusals beyond 10,000 within an hour. They aren't kept, and the preview says that some may be missing. Labels and reasons are cut off after 500 characters.
- Whether a later change to a counter added an amount or typed in a new total. Unwind assumes it added or subtracted, and says so.
- Copies that no rule describes. The preview names the changed columns that no rule mentions.
- Copies whose own primary key was changed afterwards.
- Whether a foreign key with a `PERIOD` would be broken. The preview names such keys, and if one is broken, the undo stops without changing anything. A `copy` rule can't use one, and `forget` doesn't name rows that are linked by one.
- What the right value is when a later change brought the old value back. The preview asks a person to check, but has nothing to suggest.
- Values worked out by a formula, such as a total, unless a rule covers them.
- Which columns someone really meant to change, if the app writes every column each time it saves a row. Many ORMs can do that. Unwind then asks more often than it has to.
- Whether an expression index, a partial unique index, an exclusion constraint or a check constraint would refuse an old value. The first three are named in the preview. If any constraint is broken, the undo stops without changing anything.

## Suggested rules

- A suggestion can be wrong or missing. Unwind checks that the tables, columns and types fit, but only a person can tell whether a rule is true.
- The model sees names, types and keys. If names say little, or code outside the database fills a column in an unusual way, it can only guess.
- It only looks for copies and counters. `ignore`, `external` and `redact` rules, and the minimum of a counter, have to be added by hand.
- It was tested with schemas of up to seven tables. For a large database, name a few related tables at a time.
- Names of tables and columns leave your computer. If they are secret, don't use it.
- An approved or rejected rule isn't suggested again, but one that was approved can be out of date after the app changes. Nothing notices that.

## Cost

- Every change to a tracked table takes longer, and the log grows with it. Statements that change many rows are affected most. [Results](results.md#what-does-it-cost) has measurements. Track the tables that matter, not all of them.

- Very large values work but take time. Undoing a change next to a text of 12 MB took about 8 seconds here.

## The web page

- An access token is all that someone needs to sign in. There is no password and no second step, unless people sign in with your company's account and that asks for more. It runs out after 90 days unless you choose otherwise, and tokens from before version 0.1.0 never do. If one gets lost, run `unwind user renew` or remove the account.
- With `--company`, your company only says who somebody is. Accounts and roles are still managed with `unwind user`, and somebody who leaves the company keeps an open session for up to eight hours. `unwind user remove` ends it at once.
- People are recognised by their email address unless `--claim` names something else. If your company gives the address of someone who left to a new person, the new person gets the old account here. Remove the account when somebody leaves, or use a claim that is never given twice.
- Microsoft's accounts for companies usually don't say that an address was checked, so Unwind refuses it. Use `--claim oid`, and give that number with `--sign-in`.
- It follows the standard, but we have only tried it with the provider Dex.
- Signing out ends the session here, not at your company. On a shared computer, the next person could get in again without a password.
- Who is signed in is kept in memory. Everyone signs in again after a restart, and two copies of Unwind behind one address need the same person to reach the same copy.
- Programs can't use the company's account. They need an access token.
- Only the web page and its API know accounts and roles. With the database user of the server, or on the command line, anyone can undo under any name. The log then only shows that database user.
- The name of a removed account can be given to someone else. The log then doesn't tell the two apart.
- An account sees every tracked table, with old and new values, unless it was added with `--tables` or a `redact` rule keeps a column out of the log.
- With `--tables`, an account sees only actions that changed nothing else. It can't undo what would involve another table, such as a wrong price that orders copied. Somebody who sees both has to do that. It still sees that there are other tables: a warning or the reason for a failed undo can name one. It never sees their rows.
- Only the server checks which tables an account may see, as with roles. Choosing single columns or rows isn't possible. What the app reports as refused because of a visible row is shown as the app wrote it.
- For an account with `--tables`, one page of the list looks back through at most 20,000 actions. If it may see none of these, the page says so, and the next one goes on from there.
- If an app's trigger writes to a hidden table during an undo, the person who did the undo won't see that undo in the list.
- One person can undo anything alone, unless the server was started with `--second-person-over <rows>`. Then a larger undo waits until somebody else confirms it. A request counts for a day.
- The limit is for one undo. Someone could undo several smaller actions one after another. It also doesn't count for the command line.
- Whoever may add accounts can make a second one, and so be both people.
- It has no HTTPS of its own. If other computers should reach it, put a server with HTTPS in front of it.
- After 10 wrong tokens within a minute, an address has to wait, and so does everyone who shares it, such as the people in one office. Someone there who guesses on purpose can keep the others out. The command line still works.
- Without `--proxy`, everyone behind a server in front shares one address. Unwind can't notice this by itself.
- Someone with many addresses can guess from all of them. That doesn't help them against the random tokens that `unwind user add` makes.
- The counts are kept in memory, so they start again when Unwind does. Two copies of Unwind count separately.
- It handles two previews or undos at a time, only one of them for the same account, and up to 20 more wait. While it works on a large one, everything else can pause for a second or two.
- It stops a preview after 30 seconds, or when the person who asked for it leaves. An undo is always finished, and can take longer.
- It handles three lists of actions at a time, apart from previews and with the same rules for waiting.
- Two people with large undos can still keep everyone else waiting until these are done.
- It refuses actions that involve more than 50,000 changed rows, later changes or copies. The command line has no such limit, but needs enough memory: about 300 MB for 50,000 small rows, and more for wide ones.
- One answer counts for all rows of a question. To answer for single rows, use `unwind plan --save`.
- It shows at most 200 rows for each line and says how many there are. `unwind plan --expand` shows all.
- Names of rows are taken from common columns such as `name` or `email`. A row without one is named after the rows it points to, such as an order's customer and product. If they have no name either, it shows its key.
- Some warnings use the database's own names for tables and columns, and may need a developer to explain them.
- It can't track tables or manage rules. The command line does both, and the API manages rules.

## Sealing the log

- A seal shows that the log was changed. It can't prevent it or bring back what was there.
- What isn't sealed yet can be changed without a trace. The same goes for the app's tables, and for changes that were never recorded because someone switched the triggers off.
- Without the lines that `unwind seal` gave you, someone with full rights can change the log and make all seals again. A file on the database's own server doesn't help against its administrator.
- Someone who controls the server can answer `unwind verify` with the old data and everyone else with new data.
- `unwind verify` lists what `prune`, `forget` and `scrub` removed. It can't tell whether they should have been used.
- Rules, accounts, approved code and reports of refusals aren't sealed. Actions, their changes, undos, who asked for and confirmed them, schema changes and removals are.
- Confirmations from before the update that seals them stay unsealed. Nor does a seal show that an undo should have had a second person. It only shows the ones that had.
- A seal says nothing about whether an entry was true when it was written.
- Sealing takes space, about a third of the log in our test with small rows. `prune` gives it back.

## Removing data from the log

- In a log with 10 million entries, the first `unwind seal` took 7 minutes, and each `unwind verify` 6. Later seals only read what is new.
- `prune` makes room for new entries, but the files of the log don't get smaller by themselves. Only `vacuum full` does that, and it locks the log and so every tracked table while it runs.
- An action that was deleted with `prune` can't be undone. Nor can anything that `forget` erased.
- `prune` can't see transactions that are still open. If one stays open longer than the age you give, a later change to the same row as a mistake could already be gone when it commits. Choose an age well above your longest transaction. Less than an hour isn't allowed.
- `forget` also withdraws every undo that still waits for a second person, because these requests name rows. Whoever asked has to ask again.
- `forget` works on one row. It names other tables whose logged rows belong to it, but doesn't erase those.
- `forget` can't clean descriptions of actions or the names of the people who did them, so don't put personal data in descriptions.
- If the row still exists, its data is recorded again when it changes or is deleted. Delete it first, then use `forget`.
- Erased data can stay in the database's files until PostgreSQL cleans them up (`VACUUM`), and stays in its write-ahead log and in backups for as long as you keep those.

## While an undo runs

- An app that read a wrong value before the undo can still save it afterwards. Preview the same action again to list such copies.
- App triggers run. If one changes a value that the undo wrote, the undo stops and changes nothing. If one changes other tracked rows, the undo reports it.
- The rows involved are locked until the undo finishes, so the app may have to wait. For a very large undo that can be more than ten seconds. [Results](results.md#what-does-it-cost) shows how long.
- If the rows stay busy for 5 seconds, the undo gives up without changing anything. The time can be changed.
- New orders that copied the wrong price after the preview don't stop the undo, but they aren't corrected either. The result lists them, and they need checking by hand.
- If transactions wait for each other in a circle, PostgreSQL cancels one of them. The undo steps back about 0.2 seconds before that could be the app's work. That can be too late if the computer stands still for a moment, if a trigger makes one statement of the undo wait several times, or if some connections have a `deadlock_timeout` of their own. The app then gets an error and has to try again. We expect this to be very rare.
- App transactions that run at `repeatable read` or `serializable` can fail with a serialization error if the undo changes their rows. That is normal at those levels, and the app should retry.
- `json` columns get back the same data, but not the same spacing or key order. `jsonb` columns aren't affected.
- The database only records an undo that its own log confirms. It can't check the reasons for leaving something alone, because some of them depend on the app's tables, which the owner of the log may not read. Someone who has the operator's connection and doesn't use Unwind's code could put one value back and list the rest as questions that were answered with "leave it". The stored plan and the database user show it, but the action then counts as undone.
- If an action made two rows exchange their primary keys, Unwind can't exchange them back. It says so and leaves these rows alone, whatever else the action did to them.
- If an action deleted a row and gave its primary key to another row, the deleted row can't come back in the same undo, even if the other row goes. The preview says so.
- PostgreSQL never lets an update choose the value of a `GENERATED ALWAYS AS IDENTITY` column, so a changed key of that kind can't be restored.
