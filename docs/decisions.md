# Decisions

Each entry says what was chosen, what else was considered, and why.

## Phase 0: skeleton

### 1. Support Node 20, and accept slightly older tools

**Chosen:** Vitest 4, Testcontainers 11 and TypeScript 6.0. **Alternatives:** Vitest 5 and Testcontainers 12, which need Node 22, and TypeScript 7.
**Why:** the project promises Node 20.19 or newer, so CI runs on Node 20 and 24. TypeScript stays on 6.0 because typescript-eslint doesn't support 7 yet, and the type-aware lint rules catch mistakes such as a forgotten `await` on a query.

### 2. One PostgreSQL container per test run, one database per test file

**Chosen:** start a single container, then create a fresh database for each test file. **Alternatives:** a container per file, or one shared database that is cleaned between tests.
**Why:** a container takes seconds to start and a database takes well under one. Separate databases mean test files can't affect each other's tables. Roles are shared by the whole server, so tests that create roles will need extra care.

### 3. Never fake the database: separate the logic from the query

**Chosen:** put decisions in pure functions with unit tests, and test the code that runs SQL only against real PostgreSQL. **Alternative:** pass a fake connection to the code under test.
**Why:** a fake only proves that the code matches our idea of PostgreSQL. The version check is the first example: `assertSupportedVersion` is pure, and `readServerVersion` runs the query.

### 4. Refuse servers older than PostgreSQL 16

**Chosen:** check the version and stop with a clear error. **Alternative:** try to run, and fail later on whatever is missing.
**Why:** we only test on 16, so running on an older server would be an untested claim about someone's data. Since decision 140, 17 and 18 are tested too.

### 5. Tests and type checks read the TypeScript source, not the build

**Chosen:** map `@unwind/core` to its source files for tests and type checking. **Alternative:** build first, then test the output.
**Why:** a forgotten build can't make tests pass or fail on old code. CI also runs the real build, so a broken build is still caught.

### 6. The development database uses port 54316, on this machine only

**Chosen:** publish on `127.0.0.1:54316`. **Alternative:** the usual 5432 on all network interfaces.
**Why:** 5432 is often taken by another project, and a database with a known password shouldn't be reachable from the network.

## Phase 1: capture

### 7. Capture with triggers

**Chosen:** row triggers written in PL/pgSQL. **Alternative:** read PostgreSQL's replication stream (logical decoding).
**Why:** triggers need no server settings and no replication rights, so they work on ordinary and hosted servers. They also write the log in the same transaction as the change, so neither can exist without the other. The cost is slower writes, which phase 8 will measure.

### 8. When `UPDATE OF` triggers fire (open question 1)

**Found by testing PostgreSQL 16:** they fire for every column named in `SET`, including same-value saves, `MERGE`, foreign key actions and `ON CONFLICT DO UPDATE`. They also fire when no row was changed. They don't fire when a partition is updated directly.
**Chosen:** use them to notice someone saving the same value on purpose. If the transaction has changed nothing yet, record nothing.
**Why:** a column recorded without a real change can only cause an extra question. Missing one could hide someone's decision.

### 9. Refuse partitioned and inherited tables for now

**Chosen:** `track` stops with a clear error. **Alternative:** track them, and accept the gap found in decision 8.
**Why:** a same-value save made directly on a partition would be missed without anyone knowing.

### 10. Look up the action every time, and don't trust a session setting

**Chosen:** find the current action by transaction id, using an index. **Alternative:** remember its id in a session setting to save the lookup.
**Why:** an app can change any session setting, so it could attach its writes to someone else's action. Checking a remembered id would cost the same lookup anyway.

### 11. Identify a transaction by its id and its start time

**Chosen:** both together are unique. **Alternative:** the transaction id alone.
**Why:** if the database is copied to another server, transaction ids there can repeat. New changes would then silently join an old action.

### 12. Our triggers fire first

**Chosen:** trigger names start with `00_`, because PostgreSQL fires triggers in name order. **Alternative:** a plain name such as `unwind_capture`.
**Why:** if an app's trigger updates the same row again before we log the first change, the log shows the two changes in the wrong order. A test covers this.

### 13. Log values the same way in every session

**Chosen:** the capture function fixes the time zone and the date, interval and number formats. **Alternative:** use whatever the session has.
**Why:** the same moment would be logged as different text in Delhi and London, and later look like a change. Values are compared as `jsonb`, where `10.0` equals `10` (part of open question 3).

### 14. One version counter for all tables

**Chosen:** every new or changed table definition takes the next number from one shared sequence. **Alternative:** count from 1 for each table.
**Why:** if a table is untracked and tracked again, changes in between were not seen. Starting again at 1 would make old log rows look current. With a shared counter a number is never reused.

### 15. A migration helper

**Chosen:** `runMigration`, or `unwind.begin_migration` and `unwind.end_migration` from SQL. They remove the per-column triggers and put them back. **Alternative:** give up noticing same-value saves.
**Why:** PostgreSQL refuses to drop a column, or change its type, while a trigger names it. In one transaction there is no gap. If the two halves run separately, the unfinished migration is reported.

### 16. Two ways to notice schema changes

**Chosen:** an event trigger where the server allows it, and otherwise a comparison of the stored and current table layout. `install` reports which one is active. **Alternative:** require a superuser.
**Why:** creating an event trigger needs a superuser, which hosted servers often don't give you.

### 17. Fail loudly when a change can't be recorded

**Chosen:** if a table has our triggers but isn't registered, the app's write fails with an explanation. **Alternative:** let the write through unrecorded.
**Why:** a gap in the log that nobody knows about could lead to a wrong undo later.

### 18. The app role can't touch the log

**Chosen:** the trigger functions run as `unwind_owner`, and app roles get no rights on the `unwind` schema. An app can't label its own writes as an undo either. **Alternative:** give the app insert rights on the log.
**Why:** history that the app can edit isn't evidence. This doesn't hold if the app connects as a superuser or as the table's owner, who can switch triggers off.

### 19. Treat a hidden failure as a failure

**Chosen:** `runAction` checks PostgreSQL's reply to `COMMIT`. **Alternative:** assume that no error means success.
**Why:** if a statement failed and the app swallowed the error, PostgreSQL rolls everything back and reports no error.

## Phase 2: planning an undo

### 20. The planner is a pure function

**Chosen:** a loader reads everything into one snapshot, and `planUndo(snapshot)` decides without touching the database. **Alternative:** let the planner query as it goes.
**Why:** the same snapshot always gives the same plan, so every rule can be tested in milliseconds. When the planner needs another fact, such as "is this email taken?", it lists the question and the loader looks up the answer.

### 21. Keep values as text, and calculate with exact decimals (open question 3)

**Chosen:** values stay as the JSON text PostgreSQL wrote, and `10.00` equals `10` when compared. **Alternative:** ordinary JavaScript numbers.
**Why:** JavaScript can't hold a large id or `0.1 + 0.2` exactly. A tiny rounding error in someone's balance is still an error.

### 22. Ask about every copy made while the value was wrong (open question 4)

**Chosen:** ask about all copies written after the mistake, not only those with the exact wrong value. Copies of copies are followed too. **Alternative:** match the exact wrong value.
**Why:** if someone raises the wrong price by 10% before an order copies it, an exact match misses that order. The cost is some extra questions, but they come as one group.

### 23. How several changes to one row are combined (open question 5)

**Chosen:** take the first old row and the last new row of the action. If the logged changes don't follow on from each other, leave the row alone and say so. **Alternative:** undo each change separately, in reverse.
**Why:** only the overall effect matters, and undoing it once is simpler to explain and check.

### 24. The default answer always changes nothing (open question 6)

**Chosen:** `keep`, for every kind of question. **Alternative:** a different default for each kind.
**Why:** someone who presses Enter without reading can't lose later work.

### 25. Order writes by what depends on what

**Chosen:** sort the writes by their real dependencies. **Alternative:** a fixed order, such as deletes, then inserts, then updates.
**Why:** any fixed order fails in some case. If the mistake added a product and moved orders to it, the orders must move back before the product can go. Rows that depend on each other in a circle become a question, unless the database can delay its checks.

### 26. When undoing is impossible, offer only "keep"

**Chosen:** if an email has been reused or a parent row is gone, show the question with one answer and say what is in the way. **Alternative:** offer a choice that would fail.
**Why:** the person learns what to fix first. One blocked row also blocks the rows that need it, so orders never come back without their customer.

### 27. Reverse counters by the difference, and state the assumption

**Chosen:** subtract what the mistake added, whatever happened since. The preview tells the reader when later changes exist and are taken to be additions or subtractions. **Alternative:** ask every time a counter changed later.
**Why:** the log can't tell "sold 10" from "counted the shelf and typed 90". Asking every time would make counters useless on a busy shop.

### 28. A sale during the preview doesn't make it out of date

**Chosen:** the plan's fingerprint covers every decision, but not a counter's current value. **Alternative:** include it.
**Why:** the difference is still right after another sale. If the sale would push the result below the minimum, the decision changes, and so does the fingerprint.

### 29. Leave external columns alone

**Chosen:** never restore a column such as `welcome_sent_at`, and warn instead. **Alternative:** put the old value back.
**Why:** the email was sent. Clearing the date would make the data wrong, and might make the app send it again.

### 30. Note values that already match, without asking

**Replaced in phase 5 by decision 44.**
**Chosen:** if a later change left the value equal to the one before the mistake, mention it but don't ask. **Alternative:** ask anyway.
**Why:** both answers would do the same thing. It could still hide a rare case: doubled by mistake, then halved on purpose. Phase 5 will measure how often that matters.

### 31. Show a few rows for each question (open question 7)

**Chosen:** the first three rows and a count, with an option to show all. **Alternative:** always list everything.
**Why:** 20,000 lines can't be read, and the group is what gets decided.

## Phase 3: carrying out an undo

### 32. Lock, read again, and decide again (one exception in decision 55)

**Chosen:** `apply` locks the rows and makes the plan again inside the transaction. If its fingerprint differs from the approved plan, nothing is written. **Alternative:** trust the preview.
**Why:** a preview can be minutes old. The same planner code decides both times, so the preview and the undo can't disagree.

### 33. Row locks at READ COMMITTED, not SERIALIZABLE

**Chosen:** explicit row locks. **Alternative:** the SERIALIZABLE isolation level.
**Why:** SERIALIZABLE only protects against transactions that also use it, and most apps don't. A row lock holds back everyone who tries to change the row.

### 34. Always lock rows in the same order

**Chosen:** sort by table, then by key. **Alternative:** lock rows as they come up.
**Why:** if two undos lock the same rows in different orders, each can wait for the other forever. The app doesn't follow our order. Decision 50 covers that.

### 35. A lock can't stop every late copy

**Chosen:** take a `FOR UPDATE` lock on rows that others copy from, and look for late copies afterwards. **Alternative:** claim that the lock is enough.
**Why:** the lock makes the undo wait for orders that are already being saved. But an app can read the wrong price, wait, and save its order after the undo. We tested this. Previewing the action again lists such orders.

### 36. Check the result before committing

**Chosen:** read every written row again, and roll back if a value isn't what the plan said. **Alternative:** trust that the writes worked.
**Why:** app triggers run during an undo. If putting an order back makes a trigger take stock again, the stock would be wrong without anyone noticing.

### 37. Write all columns of a row at once, and dependent rows separately

**Chosen:** one update for each row. Rows share a statement only if they don't depend on each other. **Alternative:** one statement per value, or one large statement per table.
**Why:** a rule such as `start < end` can fail if the columns are restored one after the other. And PostgreSQL chooses the order of rows inside a statement, which matters when a unique value moves from one row to another.

### 38. An action can be undone once, and the undo can be undone too

**Chosen:** an undo is an ordinary logged action. A unique index allows one successful undo for each action. **Alternative:** a separate "redo" feature.
**Why:** the same code handles both directions. Tests show that undoing an undo gives back exactly the same data. If someone tries to undo an action twice, Unwind says which action to undo instead.

### 39. The operator can record an undo, but can't edit the log

**Chosen:** two database functions that only add a record. **Alternative:** give the operator write access to the log tables.
**Why:** the person who undoes things shouldn't be able to rewrite what happened.

### 40. Restoring everything or nothing

**Chosen:** if the database refuses any part, the whole undo is rolled back, and the attempt is recorded with the reason. **Alternative:** keep the parts that worked.
**Why:** a half-finished undo is harder to understand than the mistake was.

## Phase 5: random histories

### 41. Play every history twice, on real PostgreSQL

**Chosen:** run a random history once with the mistake and its undo, and once without the mistake. Then compare every value. **Alternative:** list the expected results by hand.
**Why:** the second database shows what should have happened, so nobody has to work out the right answer. It also finds cases that nobody thought of.

### 42. Operations say what a person wants, not which values to write

**Chosen:** "raise prices by 10%" reads the live price, and customers are found by email. New rows get an id from their place in the history. **Alternative:** replay recorded values, and let the database choose ids.
**Why:** the same operation must be able to have a different effect without the mistake. If the database chose the ids, one missing customer would shift all later ids, and every later row would look wrong.

### 43. Only a question counts as asking

**Chosen:** a wrong value is a hidden error unless a question names that value or its row. **Alternative:** also accept notes and warnings.
**Why:** people skip notes. The strict count makes our own result look worse, but it's easier to defend.

### 44. Ask about a value that is back to what it was (replaces part of decision 30)

**Chosen:** if a later change left a value, or a copy of it, the same as before the mistake, ask. Keeping it is the only answer offered. **Alternative:** a note, as before.
**Why:** a price doubled by mistake and then halved on purpose looks right, but it should be half the old price. With only a note, 33 of 5,939 histories ended with a hidden error. Now none do. The cost was 117 more questions in the same histories, 75 of them not needed, for example when someone already corrected the price by hand.

### 45. Compare with two simpler tools, and be fair to them

**Chosen:** "naive" puts every old value back. "Row conflict" leaves out rows that were touched later. Both write only the changed columns, and put parents back before children. **Alternative:** publish our numbers alone.
**Why:** a number means little without something to compare it with. Making the others weaker than necessary would make the comparison worthless.

### 46. Count the known limit separately

**Chosen:** split the histories by whether the mistake changed the success of a later action, and give each group its own percentage. **Alternative:** one percentage over all histories.
**Why:** Unwind can't bring back an order that was never saved. One overall number would hide how often that goes wrong when it happens.

### 47. A new seed for every test run, a fixed seed for published numbers

**Chosen:** `npm test` plays 360 histories from a new seed and prints it. `npm run measure` plays 10,000 from a fixed seed. **Alternative:** a fixed seed everywhere.
**Why:** new seeds keep finding new cases, and the printed seed makes a failure repeatable. Published numbers must come out the same for anyone who checks them.

### 48. No waiting for the disk in test containers

**Chosen:** the test server runs with `fsync` off. **Alternative:** PostgreSQL's default.
**Why:** the container is deleted after the run, so it never has to survive a crash. A small write took about a third less time. The development database keeps the default.

## Phase 6: several people at the same time

### 49. For one row, the order of the log is the real order

**Chosen:** "later" means a higher number in the log, not a later start or commit time. **Alternative:** compare timestamps.
**Why:** PostgreSQL lets only one transaction at a time change a row, and the log number is taken while the row is locked. A transaction that started before the mistake can still change the row after it, so times would give the wrong answer. A test with eight writers checks that every change starts from what the one before it left.

### 50. The undo gives way, never the app

**Chosen:** all of an undo's waits together must fit into a short time, counted from its first lock. It is about as long as starting again takes, and never more than 0.8 of the server's `deadlock_timeout`. After that it takes only rows that are free. If one isn't, it lets go of everything and starts again, for up to 5 seconds. **Alternative:** one wait of up to 5 seconds, as in phase 3.
**Why:** when two transactions wait for each other, PostgreSQL cancels one, and it can be the app's. A test showed a sale being cancelled because of an undo. Limiting each single wait wasn't enough, because an undo can wait several times. The random shop test found that. Waiting only briefly also cut the longest wait for the app from about 0.8 to 0.2 seconds in a test where both kept blocking each other.

**Extended by decision 167:** the undo also looks at who was already waiting before it began.

### 51. Don't try to predict every lock

**Chosen:** lock the rows in the plan in a fixed order, and rely on decision 50 for the rest. **Alternative:** also work out the locks that PostgreSQL takes by itself, such as on the customer of a restored order.
**Why:** app triggers can lock anything, so a complete list isn't possible. Stepping back and trying again covers every case with one rule.

### 52. Take the strongest lock at the start for values that identify a row

**Chosen:** use `FOR UPDATE` when the undo changes a column with a unique constraint, such as an email. **Alternative:** `FOR NO KEY UPDATE`, as for other columns.
**Why:** PostgreSQL needs the stronger lock for such a change anyway. Asking for it halfway made the app and the undo wait for each other.

### 53. Always undo at READ COMMITTED, whatever the database's default is

**Chosen:** the undo names its isolation level. **Alternative:** use the default.
**Why:** if the default is `repeatable read`, the second look after locking still shows the old data. In a test, the undo then missed an order that had just been saved.

### 54. Test the busy shop at random, and check what must always hold

**Chosen:** five people work while two mistakes are undone, with no fixed order. Afterwards every sale must count, no app action may have failed, and an undo may only have written over the mistake's own values. **Alternative:** only tests where each step is planned.
**Why:** planned tests cover only the situations we thought of. This one can't be repeated exactly, so each problem it finds also gets a planned test.

## Phase 7: the command-line tool, and looking after the log

### 55. A new copy doesn't stop the undo (changes decision 32)

**Chosen:** if the only thing that changed after the preview is new rows that copied the wrong value, the undo goes ahead, leaves those rows alone and lists them. **Alternative:** ask for a new preview, as before.
**Why:** in a busy shop there is always one more order, so the preview could never stay valid. Nothing that the person approved is different. Any other change still stops the undo.

### 56. Delete old actions by their place in the log, not only by date

**Chosen:** `prune` deletes an old action only if all its changes come before every change that is kept. **Alternative:** delete everything older than the date.
**Why:** a slow transaction can start before a mistake and change the same row after it. By date it would be deleted while the mistake stays. An undo would then no longer know about that later work and could overwrite it.

### 57. Erase a whole row from the log, and say that something is missing

**Chosen:** `forget` deletes every log entry about the row, under all the keys it ever had, and removes it from saved undo plans. It records the table, the number of entries and who did it, but not which row. Later previews say what is missing. **Alternative:** keep the entries and blank out personal columns.
**Why:** Unwind can't know which columns are personal. Half-blank rows could also be put back by an undo, which would damage real data. The key isn't recorded because it can be personal itself, such as an email.

### 58. The operator can't delete history

**Chosen:** `prune` and `forget` need the owner's rights. The operator role can only undo and manage rules. **Alternative:** allow the operator everything.
**Why:** undoing is daily work and can itself be undone. Deleting history can't.

### 59. Try it for real, then roll back

**Chosen:** before asking "are you sure?", `prune` and `forget` do the work in a transaction, count, and roll back. **Alternative:** separate counting queries.
**Why:** the numbers come from the same code, so the two can't drift apart. It costs doing the work twice, which is fine for something done rarely.

### 60. Answers belong to one preview

**Chosen:** `plan --save` writes the questions, empty answers and a fingerprint of the preview to a file. `apply --answers` accepts only such a file. An unanswered question stops it with exit code 3. **Alternative:** a file with only answers, and "keep" for whatever is missing.
**Why:** "q1: restore" means nothing without knowing what q1 was. With the fingerprint, an answer can't be used for a situation the person never saw.

### 61. `--yes` skips the last confirmation, never a question

**Chosen:** `--yes` only replaces "go ahead?". Without a terminal it is required, and open questions still stop the command. **Alternative:** let it accept the default answers too.
**Why:** a script that adds `--yes` out of habit should not decide about someone's orders.

### 62. Check a suggested rule when it is approved

**Chosen:** approving runs the same checks as adding a rule. **Alternative:** only change its status.
**Why:** a suggestion can come from outside and can be wrong. A wrong rule could make Unwind treat a price as a counter.

### 63. Clean text before showing it

**Chosen:** labels, names and values lose line breaks and control characters when they are shown. **Alternative:** print them as they are.
**Why:** they come from the app's users. A label with a line break could fake a line such as "action 1 was undone", and control characters can rewrite what is on the screen.

### 64. No password option, and no guessed database

**Chosen:** the connection comes from `DATABASE_URL` or the usual `PG...` variables. If none is set, the command stops. **Alternative:** a `--password` option, and the local database by default.
**Why:** other users of a computer can see command lines. A tool that writes data shouldn't pick a database by itself.

## Phase 8: what it costs

### 65. One trigger call for each row, not for each statement (open question 2)

**Chosen:** keep the row trigger. **Alternative:** one call for each statement, which gets all old and new rows at once.
**Why:** we built both and compared them. Changing 10,000 rows took 0.87 s with the row trigger and 0.78 s with the other, and single sales showed no clear difference. That is too little to give something up. With a statement trigger, nothing says which old row became which new row if the key changed. App triggers that change a row again would also make the order in the log unclear.

### 66. Accept the cost instead of recording less

**Chosen:** leave the trigger as it is. **Alternative:** drop its foreign key, an index or the list of changed columns.
**Why:** we left out one part at a time. No single part saved more than about 16%. Most of the time goes into building the old and new row and storing them, and an undo needs both.

### 67. Measure with a server that waits for the disk

**Chosen:** the benchmark starts its own PostgreSQL with default settings and uses `pgbench` inside the container. **Alternative:** reuse the test containers, which don't wait for the disk, and time the writes from Node.
**Why:** waiting for the disk is a large part of a small transaction. Without it, the numbers wouldn't match a real server. Timing from Node would mostly measure the way to the database.

### 68. The two databases take turns

**Chosen:** measure off and on alternately, five times, and publish the middle, lowest and highest result. **Alternative:** measure one completely, then the other.
**Why:** other programs on the computer make some minutes slower than others. Taking turns spreads that over both sides. The range shows readers how steady the numbers are.

### 69. Don't make a large undo faster by checking less

**Chosen:** an undo keeps reading everything three times: before locking, after locking, and after it has finished. **Alternative:** skip one of them to save time.
**Why:** each one catches something else: an outdated preview, a change made just before the lock, and orders that copied the wrong price at the last moment. The time grows with the number of rows, and most mistakes are much smaller than 30,000 rows.

## Phase 9: refused attempts

### 70. The app reports what it refused

**Chosen:** the app calls `recordRefusal` with the row that caused the refusal, such as the missing customer. **Alternative:** find refusals in the database's error log.
**Why:** the database never sees most refusals, because the app checks first and gives up. Only the app knows what the person wanted to do and which row was in the way.

### 71. One row, and only the row that caused it

**Chosen:** a refusal names one row. **Alternative:** list every row that the attempt involved.
**Why:** an order involves a customer and a product. If the customer was missing, a mistake in the product's price has nothing to do with it. Naming only the cause keeps false alarms down.

### 72. A warning, not a question

**Chosen:** the preview counts the refusals after the mistake that name one of its rows, and says that the mistake may be the reason. **Alternative:** ask about each one, or suggest doing it again.
**Why:** there is nothing to restore, because the order was never saved, and the shop may not want it any more. In the random tests, a hidden error with this warning still counts as a hidden error.

### 73. A new refusal doesn't make the preview out of date

**Chosen:** leave this warning out of the preview's fingerprint. **Alternative:** ask for a new preview after each refusal.
**Why:** the undo writes the same values with or without it. While a mistake is live, refusals can keep coming, and they shouldn't hold up the repair.

### 74. A role of its own for reporting

**Chosen:** a new role, `unwind_app`, may call this one function and nothing else in the schema. The app's database user has to be made a member. **Alternative:** let every database user call it.
**Why:** apps still can't read or change the log (decision 18). A user who may only read data shouldn't be able to add false warnings. It is one extra step, and only for shops that use this.

### 75. Report after the refused transaction has ended

**Chosen:** `recordRefusal` takes the connection pool and not the running transaction. **Alternative:** accept either.
**Why:** a refused transaction is rolled back, and a report inside it would disappear without an error.

## Phase 10: the web page

### 76. The page sends back what was approved

**Chosen:** a preview saves nothing. To undo, the page sends the preview's fingerprint, the rows it asked about and the answers to `POST /api/actions/:id/apply`. **Alternative:** save every preview under a number of its own, and apply that number.
**Why:** a preview should change nothing, not even the log. Restarting the server loses nothing, nothing has to be cleaned up, and it is the same check that the command line uses.

### 77. Part of the same program

**Chosen:** `unwind serve` starts the server, which also hands out the built page. The API is under `/api`. **Alternative:** a second program, with a web server of its own for the page.
**Why:** there is one thing to install and start, and the database connection and error messages are shared. Because the page and the API have the same address, no other website needs to be let in.

### 78. One access token, which the page sends itself

**Chosen:** a token of at least 16 characters from `UNWIND_ADMIN_TOKEN`. The page sends it in a header and remembers it until the tab is closed. **Alternative:** a cookie.
**Why:** browsers add cookies to requests that other websites start, so another page could trigger an undo. They never add this header by themselves. The server also listens on this computer only, unless told otherwise. Decision 132 replaced the one token with an account for each person. The header stayed.

### 79. A name is written down, not proven

**Chosen:** the page asks for a name and logs it with each undo. **Alternative:** user accounts.
**Why:** with one shared token, nobody can prove who they are. The name helps colleagues who trust each other. Accounts are a project of their own. Decision 132 added them later.

### 80. One place for the wording

**Chosen:** core turns a plan into sentences and rows, and both the command line and the page show those. **Alternative:** let the page write its own sentences from the plan.
**Why:** two versions would slowly start to say different things about the same undo. The tests of the command line's text didn't have to change.

### 81. Guess what people call a row

**Chosen:** show the value of a column such as `name`, `title` or `email` next to the key. **Alternative:** only the key, or a setting for each table.
**Why:** nobody can decide about "id 2", but they can about "Blue shoe". A wrong guess only looks odd, because names are never used to decide anything.

### 82. The page chooses no answer in advance

**Chosen:** the undo button waits until every question has an answer. **Alternative:** start with "keep" selected, which is the default elsewhere (decision 24).
**Why:** a selected answer is easy to click past, and then nobody has decided. A program that calls the API still gets "keep" for what it leaves out, and the result lists it.

### 83. Say so when the outcome isn't known

**Chosen:** if the answer to an undo gets lost, the page says that it doesn't know what happened, and where to look. **Alternative:** show an error like any other.
**Why:** the undo may have been saved just before the connection broke, so "failed" could be false. Trying again is safe, because an action can't be undone twice.

### 84. Test the page in a real browser

**Chosen:** tests start `unwind serve` on a real database and click through the page in the Chrome or Edge that is already installed. **Alternative:** test the components in a simulated browser.
**Why:** it follows the rule for the database, no fakes. A simulated browser doesn't check the security headers or how the dialog behaves.

## Phase 12: the demo

### 85. The visitor makes the mistake

**Chosen:** a small shop page where you press the buttons yourself, with a button that plays the whole story for those in a hurry. **Alternative:** start with a shop in which the mistake has already happened.
**Why:** an undo is more convincing if you made the mess yourself. It also lets people try their own mistakes, not only ours.

### 86. The demo uses limited database users

**Chosen:** an administrator sets everything up and leaves. After that, the shop and Unwind each connect with a user of their own that has only the rights it needs. **Alternative:** one administrator for everything, which is less work.
**Why:** people copy demos. This one shows the setup we recommend, and a test proves that it is enough for an undo.

### 87. Every start gives a new shop

**Chosen:** the demo's database lives in memory. **Alternative:** keep the data between starts.
**Why:** a demo should work the same every time. Nothing is left on the visitor's computer except the downloaded images.

### 88. A fixed access token, on this computer only

**Chosen:** the demo's token is written in `compose.yaml`, and its ports can only be reached from the same computer. **Alternative:** create a random token at each start.
**Why:** a random one would have to be found in the program's output first. This one protects nothing but made-up data. Outside the demo there is no default token (decision 78).

### 89. The shop's page works without JavaScript

**Chosen:** plain HTML forms, written by the server. **Alternative:** a second React app.
**Why:** the shop is there to show how little an app has to do for Unwind: label its transactions. Less code around that makes it easier to find.

### 90. List what may go into the Docker image

**Chosen:** `.dockerignore` leaves out everything except the few folders the demo needs. **Alternative:** name what to leave out.
**Why:** a new private file would otherwise end up in the image until somebody remembers to add it to the list.

## Phase 11: suggestions by AI

### 91. Measure first, build later

**Chosen:** test whether a model finds the links before writing the feature, with pass marks that are committed before the run. **Alternative:** build it, then see how well it works.
**Why:** once a feature exists, any score looks good enough. This way "no AI here" stays a possible result.

### 92. Too many wrong suggestions fail the test too

**Chosen:** with 24 or more links found but more than 10 wrong suggestions, people still write the rules. **Alternative:** look only at how many were found.
**Why:** somebody has to read every suggestion. If too many are wrong, they stop reading carefully, and then a wrong rule gets approved.

### 93. A copy counts only with the right way to its source

**Chosen:** the model must also name the column that leads to the original row. **Alternative:** accept the right pair of columns.
**Why:** a transfer points to two accounts. With the wrong one, the rule would correct the wrong rows, so it is worse than no rule.

### 94. One question for each schema, one time

**Chosen:** answers are saved as they arrive, and a saved answer is never asked for again. The model, its settings and the words are fixed, and no other model steps in if it refuses. **Alternative:** ask several times and take the average or the best.
**Why:** repeating until the score is right would make the pass marks worthless. The price is that luck plays a part, because the same question can get a different answer.

### 95. Check the answer key with Unwind itself

**Chosen:** a test creates all ten schemas in PostgreSQL and adds each of the 30 links as a rule. **Alternative:** check the key by reading it.
**Why:** a mistake in the key would count right answers as wrong. The database finds wrong names and types. It can't tell whether a link makes sense, so a person still has to read the key.

### 96. Use a model with a free tier

**Chosen:** Google's Gemini Helium, called with Node's own `fetch`. The test was first written for Claude Opus 5.6 and was changed before any question was asked. **Alternative:** pay for a run with the first choice.
**Why:** anyone can repeat the test without paying, and no package is needed for one request. The score says something about this model only. The pass marks didn't change with it.

### 97. Ask in the product exactly what was tested

**Chosen:** the command uses the same model, settings and words as the test, and describes tables in the same form. Tests fail if the question or the form changes. **Alternative:** improve the question now that the test is over.
**Why:** the score is only worth something for what was measured. Changing the question means running the test again.

### 98. Show what is sent, and ask first

**Chosen:** the command prints the whole text and waits for a yes. Default values and formulas are left out, because they can hold real values. **Alternative:** explain it in the documentation only.
**Why:** names of tables can be confidential, and with a free key people at Google may read them. A script can skip the question with `--yes`.

### 99. Store suggestions as a role that can do nothing else

**Chosen:** the command switches to `unwind_ai` to store them. That role may only insert rules that are marked as suggested by AI. **Alternative:** store them with the user's own rights and set the status in the code.
**Why:** a fault in our code then can't approve a rule, because the database refuses it. `unwind init` allows the switch, so a database that was set up earlier needs it once more.

### 100. Check a suggestion before storing it

**Chosen:** a suggestion that doesn't fit the tables is shown with the reason and not stored. If foreign keys join two tables, the way between them must be one of those. **Alternative:** store everything and let the approval refuse it, as decision 62 already does.
**Why:** people should only have to read what could be true. Without the second check, any number could pass as the way to another table's id.

### 101. Don't suggest again what a person decided

**Chosen:** leave out links that were suggested, approved or rejected before, and columns that already have an approved rule. **Alternative:** show the model's full answer every time.
**Why:** the same rejected suggestion on every run teaches people to stop reading. Whoever changes their mind can still approve a rejected rule by its number.

### 102. Keep AI in a package of its own

**Chosen:** `packages/ai` holds the question and the request, and only the command line uses it. The core describes tables and stores suggestions without knowing who makes them. **Alternative:** put it in the core.
**Why:** nobody who undoes a mistake, runs the web page or uses the core as a library can ask a model by accident.

## After the last phase

### 103. Name a row after what it belongs to

**Chosen:** a row without a name of its own, such as an order, is shown as its customer and product, found through the foreign keys. **Alternative:** a setting for each table, or only the key, as decision 81 left it.
**Why:** trying the page as a new user showed that nobody can decide about "id 3". The database already knows what the order belongs to. Only the rows on the screen are looked up, and tables that the user may not read are left out.

### 104. The log may lack a value, but it always says so

**Chosen:** if `to_jsonb` refuses a row, store it column by column and name the columns that didn't fit. **Alternative:** store `json` columns as text, or let the write fail.
**Why:** PostgreSQL accepts `"\u0000"` in `json` and not in `jsonb`, so tracking a table made the app's own writes fail. That is the worst thing a log can do. Storing text would change the form of every entry for a very rare case.

### 105. Skip strings without a regular expression

**Chosen:** find the end of each string with `indexOf`. **Alternative:** a limit on the size of values.
**Why:** the expression that skipped a whole string ran out of stack on about 8 MB, so the preview failed because of a column that the mistake had not even touched.

### 106. Refuse when rows can be hidden

**Chosen:** ask PostgreSQL whether row-level security applies to the current user, and stop unless a policy is plainly `true`. **Alternative:** read the rows as the owner of the log, who might see everything.
**Why:** a hidden row was reported as deleted, which is a wrong statement in a preview that people rely on. Reading as someone else would show the user rows that the policies keep from them.

### 107. Redact by column number

**Chosen:** a `redact` rule names a column, and the trigger remembers its number. The rule is renamed together with the column. **Alternative:** compare names in the trigger.
**Why:** after a rename, comparing names would write the secret into the log without any sign of it. Other rules only do nothing then, which the preview mentions.

### 108. Only the owner of the log decides what stays out

**Chosen:** adding, approving or rejecting a `redact` rule needs `unwind_owner`, and the web page's API doesn't offer it. **Alternative:** let the operator manage it like the other rules.
**Why:** whoever can redact a column can make changes to it impossible to undo, and whoever can reject the rule can bring secrets into the log.

### 109. Say what redacting costs, and refuse where it breaks an undo

**Chosen:** a changed value that isn't in the log is a question with "leave it" as the only answer, and keys, links, counters and copies can't be redacted. **Alternative:** store a hash of the value, to see at least whether it changed back.
**Why:** a hash of something short, such as a phone number, can be guessed by trying them all.

### 110. Cleaning the old entries is a separate step

**Chosen:** adding the rule only counts older entries, and `scrub` changes them after a question. **Alternative:** do both at once.
**Why:** it can't be reversed, and it takes away the possibility to undo older changes to that column.

### 111. Write down who was connected

**Chosen:** store `session_user` with every action, next to the name that the app gives. **Alternative:** check the name, or trust it.
**Why:** the app can write any name, and `set role` doesn't change `session_user`. It is a fact for an investigation, and not a login for people. That would need accounts.

### 112. The database confirms an undo itself

**Chosen:** `finish_undo` compares what the triggers logged for this transaction with what they logged for the mistake, and refuses if a claimed value isn't back or a change isn't mentioned. **Alternative:** trust the plan that the caller sends, because only our code calls the function.
**Why:** whoever has the operator's connection can call it too. Changing one unrelated row was enough to mark any action as undone, and after that nobody could undo it for real.

### 113. An undo is closed once it is recorded

**Chosen:** after `finish_undo`, the same transaction can't change a tracked row or finish another undo. **Alternative:** check again at commit with a deferred trigger.
**Why:** otherwise the mistake could be put back right after the check. A deferred trigger doesn't help, because the caller can make it run early.

### 114. Work out twice what an action did

**Chosen:** the database follows rows through changed keys in SQL, as the planner does in TypeScript, and a test with random histories compares the two. **Alternative:** let the caller send the result.
**Why:** the caller is the one being checked. The price is the same logic in two places, and a difference would refuse an honest undo. The test found one such case, where two rows had exchanged keys.

### 115. Choose how PostgreSQL runs the check

**Chosen:** turn off nested loops and JIT compilation inside the two functions. **Alternative:** leave it to the planner of PostgreSQL.
**Why:** the changes to compare were made a moment ago, so there are no statistics about them. PostgreSQL expected one row and compared every row with every other, which took 14 seconds for 5,000 rows while they were locked. Now 20,000 rows take 2 to 4 seconds, about a seventh of the whole undo.

### 116. Don't run code of people with fewer rights

**Chosen:** before writing, look for code on the tables that belongs to someone who would gain by running it as the operator, and refuse until it is approved. **Alternative:** warn, as before, or write as the owner of the table.
**Why:** a trigger on a table read the whole log in a test, as soon as someone undid a mistake there. A warning asks the wrong person, because the operator can't judge it. Writing as the owner needs the right to become the owner, and a trigger can switch back.

### 117. Look at every kind of code, not only triggers

**Chosen:** follow PostgreSQL's own list of dependencies from a table, and read the functions in its stored expressions. **Alternative:** check the triggers.
**Why:** a check constraint with the built-in function `query_to_xml` runs any SQL, without any function of the app. A check that leaves that out only looks safe. Harmless expressions, such as `now()` or `length(name) > 0`, need no approval.

### 118. Approve a version, and look twice

**Chosen:** an approval holds a hash of the code and its owner. After writing, Unwind compares again and rolls back if anything was replaced, even if it was put back. **Alternative:** trust a function by its name, or trust a person.
**Why:** otherwise a harmless function could be approved and replaced afterwards. Trusting a person would mean trusting everything they will ever write.

### 119. Ask nobody if there is nothing to gain

**Chosen:** code of members of `unwind_owner`, and of anyone who already has all rights of the person who undoes, needs no approval. **Alternative:** approve all code.
**Why:** they could approve it themselves or do the same directly. In a small team, one person usually owns everything, and would only learn to click yes.

### 120. The log never calls a cast of the app

**Chosen:** the capture trigger leaves out columns whose type has the app's own cast to `json`. **Alternative:** approve these casts too.
**Why:** `to_jsonb` uses such a cast, and the trigger runs as the owner of the log. Whoever could create a type and use it in a tracked table could have rewritten the log with a normal update. Such casts are very rare, so leaving the column out costs little. Looking for them for every row makes recording about 10% slower.

### 121. Make a guesser wait, even with the right token

**Chosen:** after 10 wrong tokens within a minute, everything from that address is refused until the minute is over. **Alternative:** refuse only wrong tokens, so that nobody is locked out.
**Why:** if the right token still worked, a guesser would notice when they found it, and the limit would do nothing. The price is that people who share an address can lock each other out for a minute.

### 122. A request without a token is not a guess

**Chosen:** count only requests that carry a token. **Alternative:** count every request that is turned away.
**Why:** any web site can make a visitor's browser send requests to an address on their own computer, but not with a token. If these counted, opening the wrong page would lock someone out of their own Unwind.

### 123. Count networks, and believe only a named proxy

**Chosen:** an IPv6 network of the usual size for one customer counts as one address, and `X-Forwarded-For` counts only if it comes from an address given with `--proxy`. **Alternative:** count single addresses, and read the header whenever it is there.
**Why:** otherwise a guesser could look like someone new for every request, by changing the address or by writing another one into the header.

### 124. Write the limiter ourselves

**Chosen:** about 60 lines that keep the counts in memory, for at most 10,000 addresses. **Alternative:** the package `@fastify/rate-limit`, or counts in the database.
**Why:** the package is made for counting requests. This has to count wrong tokens by the rules above, which would be our own code either way. Counting in the database would let a guesser make the shop's database work. Unwind runs as one process, so nothing has to be shared.

### 125. Refuse tokens that are easy to guess

**Chosen:** count the characters that don't follow from the one before, and refuse a token with fewer than nine. **Alternative:** only a minimum length, or rules such as "one digit and one capital letter".
**Why:** sixteen times the letter a was long enough. Rules about kinds of characters refuse good random tokens and accept `Password12345678`. This check finds only the plainest mistakes, so the help still recommends a random token.

### 126. Drop refusal reports that are too many, and say so

**Chosen:** keep 10,000 reports within an hour, note the hour in which more came, and mention it in the preview. **Alternative:** return an error to the app, or keep everything.
**Why:** a visitor can cause a refusal as often as they like, and each one was stored with a text of any length. An error would disturb the app while it is explaining the refusal to a person. Leaving reports out silently would make the number in the preview wrong.

### 127. A primary key is a unique value too

**Chosen:** before putting an old key back, check whether another row has it, and let that row move first. **Alternative:** leave it to the database to refuse, as before.
**Why:** the planner did this for every unique column except the primary key, so the preview offered undos that then failed. The random test for decision 114 found it after rows had moved up one after the other. It now also fails if any undo that was offered can't be carried out.

### 128. Work on two previews at a time

**Chosen:** the server works on two previews or undos at once, lets 20 wait and refuses more. Someone who already has one running lets others go first, and whoever leaves loses their place. **Alternative:** start everything at once, as before.
**Why:** twelve previews of a 20,000-row mistake made the list of actions wait for up to 45 seconds. They all shared one processor and all ten database connections. Now it is about a second, and the twelve are finished in 18 seconds instead of 62.

### 129. Look for the slow line before adding a queue

**Chosen:** measure one preview first. A list was copied again for every row, which took 2.6 of the 3.9 seconds in which nothing else could run. **Alternative:** move the planner to a thread of its own.
**Why:** a queue alone would only have hidden this. After the fix, the longest pause was 0.8 seconds. A thread would remove that too, but it needs its own database connections and has to send every plan across, so it isn't worth it yet.

### 130. Leave very large actions to the command line

**Chosen:** the server stops reading after 50,000 rows of any kind and names the command to use. **Alternative:** try, and hope that the memory is enough.
**Why:** if the memory runs out, the server ends for everyone, and perhaps in the middle of someone's undo. Changed rows alone aren't enough to count, because one wrong price can have been copied into a million orders.

### 131. Don't wait long for a locked table

**Chosen:** when only reading, give up after 5 seconds if a table is locked. **Alternative:** wait, as PostgreSQL does.
**Why:** only something like a migration locks a table against reading. Two previews that wait for it would take both places, and nobody else would get one.

### 132. An account for each person

**Chosen:** everyone has a token of their own, and the server writes the name of its account into the log. This replaces the shared token and the typed name (decisions 78 and 79), which the first plan had for version 1. **Alternative:** keep the shared token next to the accounts.
**Why:** as long as a shared token works, its holder can undo something under a colleague's name, and nobody can be locked out alone. A name in the body of a request is refused and not ignored, so that no program believes it had an effect.

### 133. Random tokens, and no passwords

**Chosen:** Unwind makes a random token of 256 bits, shows it once and stores its SHA-256 hash. **Alternative:** passwords with a slow hash, or signing in through another service.
**Why:** people choose passwords that can be guessed and use them elsewhere too. A slow hash protects weak secrets, and this one can't be found by trying. A service would be the better choice for a large company, but every small team would have to set one up first.

### 134. Three roles, checked in the server

**Chosen:** `viewer`, `operator` and `admin`, each with everything that the one before may do. **Alternative:** a database user for every person.
**Why:** the database already limits what the server as a whole can do. A user for each person would need a password and rights on every table of the app for each of them. The price is that the roles only count on the web page.

### 135. Only the owner of the log manages accounts

**Chosen:** the server can ask whose token something is, but can't list, add or change accounts. That needs the command line and `unwind_owner`. **Alternative:** a page for admins.
**Why:** someone who breaks into the server or steals an admin's token can't make themselves an account that stays.

### 136. Count a guess before looking it up

**Chosen:** an attempt counts as wrong until the database says that it is right. Requests with the same token at the same moment share one look. **Alternative:** count after the answer.
**Why:** the token is now in the database, so checking takes a moment. In that moment 200 guesses could arrive together and all be looked up.

### 137. Every attack has a test

**Chosen:** [SECURITY.md](../SECURITY.md) lists attacks next to the test that tries each one, and another test checks that all of these exist. **Alternative:** a page of text about security.
**Why:** a reader can check it instead of believing it, and it can't name a test that was renamed or removed. Writing it also found the holes behind the next two decisions.

### 138. Show code for approval the way PostgreSQL reads it

**Chosen:** `trust` starts a new line at a carriage return, writes characters that can't be seen as numbers, and warns about them. **Alternative:** replace them with spaces, as everywhere else.
**Why:** a carriage return alone ends a comment in PostgreSQL. As a space, the code after it looked like part of the comment, and somebody would have approved it.

### 139. Clean all output in one place

**Chosen:** whatever the command line prints goes through one function that lets only text and new lines out. Text from the database is also kept on its own line where it is put together. **Alternative:** only the second.
**Why:** one place had been forgotten, and a name in the app could clear the terminal of whoever undid something. In JSON, such characters are written as numbers, so that programs still get the exact value.

### 140. Test on 17 and 18, and test what is new in them

**Chosen:** CI runs all database tests on PostgreSQL 16, 17 and 18. A separate file tests what only newer versions can do, always on a PostgreSQL 18 of its own. **Alternative:** only run the existing tests on more versions.
**Why:** the existing tests passed on 18 at once, and that proved little. They were written for 16, so none of them used a virtual column, a key with a period or a key that isn't enforced. Trying those by hand showed three mistakes. The worst was a `copy` rule on a virtual column, which was accepted and then never found a wrong copy.

### 141. Treat a virtual column as not recorded

**Chosen:** the log names it without a value, and rules that need the value are refused. **Alternative:** read the row again to get the value, or refuse to track such tables.
**Why:** a trigger sees null there, and a log that says null is wrong. Reading again would only work for the new row, and cost every write something. An undo doesn't need the value.

### 142. Updates in small numbers

**Chosen:** Dependabot opens one pull request a month for small updates, and leaves out versions that need Node 22. CodeQL and `npm audit` also run every Monday. **Alternative:** separate pull requests, as soon as something is new.
**Why:** many small pull requests are merged without reading them. Security updates come at once, whatever the schedule. The audit leaves out development tools, because nobody who uses Unwind installs them.

### 143. Seal the log apart from the app's work

**Chosen:** a command seals whatever is new, as often as someone wants. **Alternative:** give every change the hash of the one before, at the moment it is written.
**Why:** for that, every transaction of the app would have to wait until the one before it has ended. The price is that a change to the log can't be noticed before the next seal.

### 144. Keep one line outside the database

**Chosen:** `seal` gives out a line, and `verify` compares with it and warns if there is none. **Alternative:** only store the seals in the database, or sign them with a key.
**Why:** whoever can change the log can also make new seals. A key would have to be kept away from the same people, and could be stolen without anyone noticing. The line is no secret.

### 145. A random number in every hash

**Chosen:** each entry is hashed with a random number of its own, which `forget`, `prune` and `scrub` erase. **Alternative:** hash only the entry.
**Why:** a phone number or an email can be found from its hash by trying them all (see also decision 109). Then `forget` wouldn't have forgotten anything.

### 146. List removals instead of hiding them

**Chosen:** the three commands record what they did, and only then do sealed entries count as removed on purpose. `verify` lists them and checks the numbers. **Alternative:** accept any entry that is missing, or never allow a removal after sealing.
**Why:** erasing personal data has to stay possible. Someone could misuse `forget` to hide something, but not without it being listed with a name, a time and a table.

### 147. Work out the hashes outside the database

**Chosen:** `verify` reads the entries and hashes them in Node. **Alternative:** a function in the database that says whether all is well.
**Why:** whoever changes the log could replace that function too. It takes longer: 11 to 17 seconds for 240,000 entries here.

### 148. A key that became unclear stays unclear

**Chosen:** once an action has mixed up two rows, nothing it does later under the key that one of them left is undone. **Alternative:** work out from the contents which row is which.
**Why:** the planner took such a row for a new one. If it was then deleted, the undo put it back under a key that it never had before the action. Comparing contents fails when two rows look the same, and exchanged keys are rare. A random history in CI found this, because the database refused the undo. The test now also checks that every row that comes back was there before.

### 149. Every question has a name of its own

**Chosen:** the question about a deleted row whose key is in use has another id than the question about the row that has the key now. **Alternative:** ignore answers to questions that can only be answered with "leave it".
**Why:** both had the same id, so restoring one also chose the other, and the undo stopped with an internal error. The database reads the answers by id too, so ignoring one in the planner wouldn't have been enough. The random test found it, and now also answers the questions in different ways.

### 150. The page brings its own dark colors

**Chosen:** the page follows the computer's light or dark mode, has a button to choose the other one, and asks the browser extension Dark Reader to leave it alone. The colors are written with `light-dark()`, which browsers know since May 2024. **Alternative:** let the build translate it for older browsers, as before.
**Why:** Dark Reader couldn't read the translated colors, and the token field and the button became invisible. In a browser older than that, the page works but has no colors of its own.

### 151. Tell strangers nothing about the database

**Chosen:** if the database can't be used, the server says only that, and its own log has the reason. Problems that Unwind has fixed words for, such as a missing installation, are still explained. A missing right is named only to someone who is signed in. **Alternative:** pass the database's message on, as before.
**Why:** a request with a made-up token got the database's address when it was down, and its user name when the password was wrong.

### 152. Limit mistakes, not tries

**Chosen:** an address gets only as many token lookups at once as it could still get wrong, and the others wait for those to end. **Alternative:** count each lookup as wrong until the database has answered (decision 136). That stopped guessers, but also the eleventh person of an office who arrived at the same moment.
**Why:** both have to hold: 200 guesses at once still get 10 answers, and 40 people at once all get in.

### 153. Stop a preview that nobody waits for

**Chosen:** when the caller leaves, or after 30 seconds, the server has the database end that connection. An undo is never stopped this way. **Alternative:** cancel the statement. That does nothing if it arrives between two statements, and the next one then runs to its end.
**Why:** someone could start two slow previews, close the page, and block every undo until they had finished. An undo goes on, because otherwise nobody would know what became of it.

### 154. Survive a connection that the database ends

**Chosen:** listen for errors on a connection while it is in use, not only while it is in the pool. **Alternative:** leave it to the pool, as before.
**Why:** the pool stops listening when it hands a connection out. If PostgreSQL restarted during a preview, the whole server ended. The test for decision 153 found this.

### 155. Limits for each account, and not only for each address

**Chosen:** one account gets one preview or undo at a time, five places in the queue and 300 requests a minute from wherever it asks. An address may send 1,200. **Alternative:** limits for each address only, and both places for one person if nobody else is waiting.
**Why:** whoever has two slow previews running blocks someone who comes a second later. An office shares one address, and one account can be used from many.

### 156. Tests that a busy computer can't break

**Chosen:** time limits in tests are long and only end what hangs. The random and the concurrent tests run after the others, not next to them. Tests that need a preview to be slow hold it up themselves instead of relying on a lock. **Alternative:** try failed tests again.
**Why:** with three groups at once on a laptop, 11 tests ran out of time although nothing was wrong. The same load now passes. Trying again would also hide real problems with timing.

### 157. A second app for the experiment

**Chosen:** the same experiment with 18 tables of a wholesale company, played with right, missing and wrong rules. Its results stand next to the shop's. **Alternative:** more tables for the shop.
**Why:** the shop has three tables, its rules were right, and nobody types in a counted total. That is why it had no hidden errors. A reader has to know what happens when this isn't so.

### 158. Ask for foreign code once for all tables

**Chosen:** look for code of others in all tables at once, and only then in each table if there is any. **Alternative:** always ask for each table, as before.
**Why:** the second app showed it. Planning the question took about 14 ms for each table, so a small undo took 1.3 seconds with 18 tables. It now takes about a third of that, and the answer is the same.

### 159. Health, metrics and a log for programs

**Chosen:** `/healthz` says whether the process works, and `/readyz` whether the database does too. `/metrics` needs an account. Every request has a number that the server chooses, and an error shows it to the caller. **Alternative:** one address for both checks. Then a database that is away for a minute would make every copy of the server start again.
**Why:** without them, nobody finds out that previews are slow or that someone guesses tokens until a person complains.

### 160. Write the metrics ourselves

**Chosen:** about 150 lines that count and print the text format of Prometheus. **Alternative:** `prom-client`, which is no longer maintained under this name. Its successor `@prometheus-io/client` needs Node 22.
**Why:** Unwind supports Node 20, and the format is a few lines of text. When Node 20 is dropped, the successor is the better choice.

### 161. Access tokens run out

**Chosen:** 90 days unless `--days` says otherwise, and `unwind user renew` gives an account a new token. A token that ran out gets an answer that says so, and doesn't count as a guess. **Alternative:** short sessions with a password.
**Why:** a token that nobody uses any more is easily forgotten, and used to work forever. Only its owner has it, so saying that it ran out helps nobody else. Tokens from before this keep working, because an update must not lock everyone out.

### 162. Two people for a large undo

**Chosen:** if the server is told to, an undo that writes to more rows than a limit is only kept as a request. Another person sees the same preview with the first person's answers, and confirms it by approving that. The database refuses the same name twice. It is off unless asked for. **Alternative:** a second person for every undo, or for some tables.
**Why:** a wrong undo of ten thousand rows is a new accident, but most undos are small and urgent. The limit counts the rows that would be written with these answers, not those in the preview. A row counts once, however many of its values change. Whoever confirms has to approve exactly what the first person did, and otherwise it counts as a new request. That includes answers for single rows, which can only be given through the API. The page can't show those, but says that there are some. The command line has no such limit, because whoever has the database's password could get around it.

### 163. Pin what the build uses

**Chosen:** GitHub actions and Docker images are named by their hash, a test checks it, and Dependabot suggests new ones every month. **Alternative:** names such as `v7` and `postgres:16`.
**Why:** whoever takes over an action's repository can move its tag, and it would then run with our rights. A test that fails today should also fail tomorrow on the same image.

### 164. Show the coverage, without a goal

**Chosen:** `npm run coverage` and a report from CI for whoever wants to look. **Alternative:** fail below some percentage.
**Why:** the random histories say more about whether an undo is right than a percentage does, and a goal rewards tests that check nothing.

### 165. A list of where each SQL function is

**Chosen:** migrations stay as they are, and packages/core/sql/README.md names the file with the current version of each function. Tests compare it with the files and with a real database. `forget` is written out again, because migration 016 made it by replacing text. **Alternative:** move all functions into files that every update installs again.
**Why:** several functions were changed two or three times, and a reader couldn't tell which version counts. Moving all of them would be a large change to code that works, and nobody who uses Unwind would notice a difference.

### 166. Smaller files

**Chosen:** the loader, the planner's warnings and questions, and the commands have files of their own. The planner is still one pure function. **Alternative:** leave three files of about 500 lines.
**Why:** each held several things that change for different reasons. Nothing they do has changed.

### 167. Ask who is already waiting

**Chosen:** before every statement that may have to wait, the undo asks PostgreSQL how long everyone has been waiting, and stops waiting itself 0.2 seconds before the first of them would be checked for a deadlock. **Alternative:** never wait for a row while holding others.
**Why:** decision 50 only counted from the undo's first lock. Someone who had already waited for another customer had less time left than that. If the undo closed the circle, the app's work was cancelled. The random shop test failed once with such an error, and a planned test then showed how it can happen. Another one showed that after slow reading, a circle of two was enough, because the limit was still the one from before the reading. Asking only once, before the first lock, left an undo that reads slowly no time to wait for a trigger. We built the alternative too. It gave the undo no place in the queue, and with eight connections that changed the same four products without a pause, no undo got through. With the chosen rule, undos took about as long there as before.

### 168. Send the page's files without `@fastify/static`

**Chosen:** about ten lines that use `@fastify/send`, the package underneath it. **Alternative:** tell npm to use a newer `glob` than `@fastify/static` asks for.
**Why:** `npm audit` reported two problems in `glob`. Our server never ran that code, but a check that is always red is soon ignored. The newer version installed, but npm called it invalid afterwards, so the next update could have brought the old one back. The page is three files and needs no searching of folders.

### 169. Confirm an undo and carry it out in one step

**Chosen:** `finish_undo` also writes down who confirmed the undo, in the same transaction. There is no longer a function that only confirms. **Alternative:** keep it, and take the confirmation back if the undo fails.
**Why:** the request used to be marked as confirmed before the undo ran. If a row was locked just then, nothing was undone, but the request was gone and the result even said who had confirmed it. Taking it back would fail in exactly the cases that matter, such as a lost connection. Now there is no confirmation without an undo.

### 170. Seal who confirmed

**Chosen:** the confirmation is an entry of its own in the sealed log, with the undo that it belongs to. **Alternative:** add the names to the entry of the undo.
**Why:** a second person is there to make one person honest, so the record of it must not be easier to change than the rest. Adding it to the undo's entry would change its text, and every older seal would look broken. Confirmations from before this have no undo to point at and stay unsealed. `forget` withdraws all requests that still wait. Looking for the ones that name the row would be more code for something that takes a minute to ask for again.

### 171. A failed check afterwards is not a failed undo

**Chosen:** if looking for late copies fails after the undo was saved, the result is still "undone", and says that this one thing isn't known. **Alternative:** try again until it works.
**Why:** a migration that waited behind the undo gets the table as soon as the undo ends, and then the check runs into its time limit. The command line ended with an error, although everything had been put back. Whoever reads that tries again, or repairs the data by hand. The preview of an undone action makes the same check, so nothing is lost.

### 172. A queue for lists of actions

**Chosen:** lists wait in a second queue, three at a time and one for each account. They stop when the caller leaves or after 30 seconds, like previews. **Alternative:** put them in the queue for previews, or count the rows when an action is recorded.
**Why:** each list counts the changed rows of up to 200 actions, so one page can be as much work as a large preview. Nothing limited how many ran at once, and ten of them took every connection, so nobody could even sign in. In the same queue, two slow previews would stop everyone from looking around. Counting while recording would slow down the app for a number that only a list needs.

### 173. An index for who did it

**Chosen:** an index on the actor and the action's number, for actions that have one. **Alternative:** none, as before.
**Why:** the list for one person read all actions, 20,002 in our test for a single match. The index adds one small entry for each action, not for each changed row. The benchmark shows what it costs.

### 174. Try it on somebody else's app

**Chosen:** Miniflux from its official image, used through its own API, in the normal tests. **Alternative:** only its tables, filled by us.
**Why:** our own two apps could be easier than we notice. An app that we only filled with data would still be changed the way we imagine. Miniflux needs nothing but PostgreSQL, starts in a few seconds, and has things that our shops lack, such as its own types, lists in a column and a search index. Its image is pinned, so a new version can't break a test by surprise.

### 175. A demo that can be on the internet

**Chosen:** a second Compose file with a web server in front that gets its own certificates. At every full hour, the shop's database is dropped and copied again from one that nobody has used. **Alternative:** a shop of its own for each visitor.
**Why:** most people who hear about a project don't install it. Copying a finished database takes a fraction of a second and resets everything, including the log and its numbers. Deleting rows would leave the numbers, and would need to know every table. A shop for each visitor would be nicer, but needs somebody to clean up, and the demo isn't worth that. The process that faces visitors has no right to do any of this. Another one does it, and nobody can reach that.

### 176. Limits for visitors of the shop

**Chosen:** 30 changes a minute for one address and 2,000 an hour for everybody, only when the shop knows its web server. **Alternative:** let the web server limit them.
**Why:** Caddy can't do that without an extra module, which would mean building our own image of it. The shop can say what is going on in a sentence, and it reuses the limiter that Unwind's own server has.

### 177. Limit an account to some tables

**Chosen:** an account can have a list of tables. It sees an action only if the action changed nothing else, and an undo that would involve another table is refused. **Alternative:** show the visible part of every action.
**Why:** a support team that corrects orders has no reason to see payments. Showing half of an action would invite someone to undo half of it, and the preview couldn't say what is missing without saying what it is. An action that is hidden gives the same answer as one that doesn't exist. The check is part of reading the log, where every preview and undo starts, and runs in the same transaction. The server makes it and not the database, like the check of the role: the database only knows the server's own user. An admin sees everything, because rules decide about every table.

### 178. Delete the past in steps, and no partitions

**Chosen:** `unwind prune` finds out first what can go, and then deletes about 50,000 entries in each transaction. **Alternative:** partitions of the log by month, which can be dropped at once.
**Why:** it used to be one transaction, which also read everything that stays. With 10 million entries, deleting a tenth took 78 seconds, a third of it for reading. Now the work depends on what goes, and each step gives back its locks. Partitions would be faster still, but they cost more than they give here. Before PostgreSQL 17, a partitioned table can't number its own rows. The seals rely on a trigger that sees every deleted entry, and dropping a partition doesn't fire it. An action and its changes could lie in different months. And every log that exists would have to be copied. Whoever deletes the past every night never has much to delete.

### 179. Sign in with the company's account

**Chosen:** OpenID Connect with the library `openid-client`, and a session in a cookie. The company only says who somebody is. Roles stay in the accounts here. **Alternative:** leave it to a proxy in front that sets a header with the name.
**Why:** a token that is handed out by hand can be lost, and nobody notices when its owner leaves. A header from a proxy is easy to set up wrongly, and then anyone can send it. Roles from the company would need a mapping that is different at every provider. The library is certified and does the cryptography, which we shouldn't write ourselves. The session ends after an hour without use and after eight hours in any case. It is in memory, because the server's database user can't write accounts, and letting it write sessions would give a stolen database password a way to make one. The cookie only counts with a header that other sites can't send, so it adds no way in from elsewhere. The tests use a small provider of our own that can lie on purpose, and a real one, Dex, in the browser.

### 180. Describe the API in a file that tools read

**Chosen:** the server offers `/openapi.json`. What a request may hold comes from the same objects that Fastify checks. Every answer in the server's tests is compared with it. **Alternative:** a file written by hand, or one generated from the TypeScript types.
**Why:** a description that nobody checks is soon wrong, which is worse than none. The comparison costs nothing, because the tests ask for these answers anyway. A generator would be one more tool that has to fit our versions of Node and TypeScript. Nobody needs a token to read it, because it is the same for everyone.

### 181. A dashboard with the demo

**Chosen:** Prometheus and Grafana as an addition to the demo's Compose file, with one dashboard and five alerts. **Alternative:** only name the numbers in the documentation.
**Why:** numbers are of no use until somebody looks at them, and choosing the right ones takes longer than importing a file. A test checks that the dashboard and the alerts only ask for numbers that exist. The connections to the database and the queue of the lists were missing, which are the first things to look at if Unwind is slow.

### 182. Let tools that we didn't write attack the server

**Chosen:** Schemathesis and ZAP attack a real server with a real database, signed in as an admin, for every pull request and after every change. Both are pinned. Anything they report fails the run, also a hint, unless it is on a list with the reason. **Alternative:** only our own attacks.
**Why:** whoever writes the code tests what they thought of. Schemathesis invents requests from the description of the API and checks the answers against it. ZAP tries what is known to work on other servers. The limit on requests is raised for them, because otherwise they would mostly be turned away and find nothing. Afterwards, the server must not have reported a fault, and the log must still match its seals. Their first runs found no way in. They led to four more headers and to a clear message for a table named like a number.

### 183. Force fixed versions of two packages that Testcontainers brings

**Chosen:** `overrides` in `package.json` for `glob` and `uuid`. They can go once Testcontainers is updated. **Alternative:** Testcontainers 12, or closing the warnings on GitHub.
**Why:** Testcontainers 12 needs Node 22, and Unwind supports Node 20. Only the tests use these two packages, and never the parts with the mistakes. But a list of warnings that everyone has learned to ignore also hides the one that matters. The fixed versions still run on Node 20.
