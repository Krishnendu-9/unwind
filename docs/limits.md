# Limits

What Unwind cannot see or does not support. This list grows as each part is built.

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
