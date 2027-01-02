# Changelog

What is new in each version of Unwind, with the newest version first.

## Unreleased

### Added

- The demo can be put on the internet, with HTTPS and a new shop every hour. See `demo/live`.

- An account can be limited to some tables: `unwind user add <name> --role viewer --tables products`.
  `unwind user change` changes that later.

- People can sign in with their company's account instead of a token: `unwind serve --company <issuer>` and
  `unwind user add <name> --role <role> --sign-in <email>`. It works with any provider that speaks OpenID
  Connect.
- The server describes its API at `/openapi.json`.
- `/metrics` also shows the connections to the database and how many lists of actions wait. `demo/monitoring`
  has a dashboard for Grafana and alerts for Prometheus.
- The server sends four more headers that keep other web sites away from it.

### Changed

- The numbers `unwind_queue_running` and `unwind_queue_waiting` have a label `queue`.
- `unwind prune` goes in steps of about 50,000 entries and no longer reads what it keeps. If it is stopped,
  what was deleted so far stays deleted, and the rest of the log is complete.
- `unwind seal` also covers who asked for and who confirmed a large undo.
- `unwind forget` withdraws undos that still wait for a second person, because they can name the row.
- This version changes the database. Run `unwind init` and restart `unwind serve` together.

### Fixed

- Lists of actions wait for their turn too, and stop when nobody waits for them any more. Before, a few
  people who reloaded the page often could take every connection to the database.
- Previews and undos of recent actions stay fast in a log with millions of entries.
- The actions of one person are found without reading everyone else's.
- An undo that was saved is no longer reported as an error if the check for late copies fails after it.
- If a confirmed undo fails, for example because a row is locked, it can be confirmed again. Before, the
  first person had to ask again.
- The server no longer installs a version of `glob` with known problems. It never used the code in question.

## 0.1.0 (2026-12-30)

The first release. Unwind undoes one past action in a PostgreSQL database and keeps everything that was
done after it. It is tested on PostgreSQL 16, 17 and 18, and needs Node.js 20.19 or newer. It hasn't
been used in production yet.

### Undoing a mistake

- **Recording:** Unwind records changes to the tables you choose, and who made them if the app says so.
- **Preview:** you see what an undo would do before anything is written. If something that matters
  changes after that, nothing is written and you get a new preview.
- **Later work stays:** if somebody changed a value after the mistake, Unwind asks instead of
  overwriting it.
- **Copied values:** once a rule says which column is a copy, it finds values that came from the mistake,
  such as a wrong price in an order.
- **Counters:** a number that a rule marks as a counter, such as stock, is corrected by the difference.
  Later sales still count.
- **Refused attempts:** if the app reports them, the preview lists what was probably refused because of
  the mistake, such as an order from a deleted customer.
- **Undoing an undo:** an undo is recorded like any other action, and can be undone too.

### Ways to use it

- **Command line:** `unwind` sets everything up, finds actions, previews them and undoes them.
- **Web page and HTTP API:** each person has an account that may only look, also undo, or manage the
  rules too.
- **Demo:** a made-up game shop that starts with one Docker command.
- **Suggested rules (optional):** an AI model can suggest which columns are copies or counters. A
  suggestion does nothing until a person approves it, and AI never decides anything during an undo.

### Safety

- An undo gives way to the app's own work, so that PostgreSQL doesn't cancel that work to end a
  deadlock. The limits name the rare exceptions.
- Unwind reads every row it wrote again. If a value isn't what it should be, everything is rolled back.
- The database checks every undo against its own log before it accepts it.
- With `unwind serve --second-person-over <rows>`, a second person has to confirm a large undo.
- `unwind trust` shows code of the app that could misuse Unwind's rights. An undo doesn't run it until a
  person has approved it.

### Security and privacy

- Access tokens run out after 90 days unless you choose otherwise. `unwind user renew` replaces one.
- Requests are limited for each account and for each address.
- `unwind seal` and `unwind verify` help you notice if somebody changes the log.
- `unwind forget` erases one row's data from the log, and `unwind scrub` one column's values.

### Running it

- `/healthz` and `/readyz` say whether the server works, and `/metrics` has numbers for monitoring.
- `unwind serve --log json` writes a log that other programs can read. Each request has a number.
- `unwind doctor` looks for changes that wouldn't be recorded.

### Known limits

- Unwind only knows about changes that were made after you started to track a table.
- It can't undo anything outside the database, such as an email or a payment.
- It can miss copies that no rule describes.
- Recording makes writing slower, most of all for statements that change many rows.

[All limits](https://github.com/bykrishnendu/unwind/blob/main/docs/limits.md) ·
[How often it is right, and what it costs](https://github.com/bykrishnendu/unwind/blob/main/docs/results.md) ·
[Security](https://github.com/bykrishnendu/unwind/blob/main/SECURITY.md)

### Updating from an earlier copy

Run `npx unwind init`. It keeps the log and the rules. Existing access tokens keep working, and don't run
out until you renew them.
