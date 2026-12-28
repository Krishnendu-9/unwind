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
**Why:** we only test on 16, so running on an older server would be an untested claim about someone's data.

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
