# Changelog

## 0.1.0 (not released yet)

The first version with a number. It hasn't been used in production.

### What it does

- Records changes to the tables you choose, on PostgreSQL 16, 17 and 18, and undoes one action while
  keeping later work.
- Previews every undo, finds values that were copied from the mistake, and asks when it isn't sure.
- Has a command line, a web page and an HTTP API with accounts and roles.
- Seals the log, so that later changes to it can be noticed.

### Security and safety

- Access tokens run out after 90 days unless you choose otherwise, and `unwind user renew` replaces one.
- With `unwind serve --second-person-over <rows>`, a second person has to confirm a large undo.
- Requests are limited for each account as well as for each address. One account gets one preview or
  undo at a time.
- Before someone signs in, errors say nothing about the database.

### Running it

- `/healthz`, `/readyz` and `/metrics`, request numbers, and `unwind serve --log json`.
- A preview stops when the person leaves or after 30 seconds. The server keeps running if PostgreSQL
  ends a connection during a preview.
- Small undos are faster when many tables are involved.

### Updating from an earlier copy

Run `npx unwind init`. Existing access tokens keep working and never run out until you renew them.
