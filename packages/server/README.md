# @unwind/server

The HTTP API and the web page behind `unwind serve`.

Every address needs the header `Authorization: Bearer <token>`. Bodies and answers are JSON. A program
gets an account of its own, such as `npx unwind user add nightly-check --role viewer`. A `viewer` may
use every address that has no role next to it.

| Address                       | What it does                                                                      |
| ----------------------------- | --------------------------------------------------------------------------------- |
| `GET /api/me`                 | The name and role of your account                                                 |
| `GET /api/actions`            | Newest first. Takes `limit` (up to 200), `before` (an id) and `actor`             |
| `GET /api/actions/:id`        | One action with every row it changed                                              |
| `POST /api/actions/:id/plan`  | The preview, in plain words. Changes nothing                                      |
| `POST /api/actions/:id/apply` | Undoes it. Needs `fingerprint` and `items`, and takes `answers`. Role: `operator` |
| `GET /api/rules`              | All rules                                                                         |
| `POST /api/rules`             | Adds a rule, such as `{"kind":"counter","table":…,"column":…}`. Role: `admin`     |
| `POST /api/rules/:id/approve` | Uses a suggested or rejected rule. Role: `admin`                                  |
| `POST /api/rules/:id/reject`  | Stops using a rule. Role: `admin`                                                 |

For `apply`, take `fingerprint` from the preview and put the `itemIds` of all its questions in
`items`. `answers` gives `keep` or `restore` for the id of a question or of a single item. What has
no answer is kept.

| Status | Meaning                                                                                                                                                          |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200    | Done, or there was nothing to change                                                                                                                             |
| 201    | The rule was added                                                                                                                                               |
| 400    | The request makes no sense                                                                                                                                       |
| 401    | The token is missing or wrong, or its account was removed                                                                                                        |
| 403    | Your role may not do this, row-level security can hide rows from the server's database user, or an undo would run code that nobody has approved. Nothing changed |
| 404    | There is no such action                                                                                                                                          |
| 409    | Not undone, and nothing changed. `result` says why, and `preview` may have a new preview. For a rule: it already exists                                          |
| 413    | The request is too large: over 64 KB, or 32 MB for `apply`                                                                                                       |
| 422    | The answers can't be carried out, or the action involves too many rows for this server. Nothing changed                                                          |
| 429    | Too many wrong tokens, requests or waiting previews. The header `Retry-After` says how many seconds to wait. Nothing changed                                     |
| 500    | A fault in the server. Its output has the details                                                                                                                |
| 503    | The database can't be reached, isn't ready or refused.                                                                                                           |

After a 500 or 503 from `apply`, look at the list of actions, because the undo may have happened.

An address that sends 10 wrong tokens within a minute has to wait until the minute is over, even with
the right token. With the right token, it may send 300 requests a minute. Wrong tokens are reported in
the server's output with the time and the address, but without the token.

Single actions, previews and undos are worked on two at a time, and up to 20 more wait for their turn.
Anything else is answered at once. More than 50,000 changed rows, later changes or copies are left to
the command line.

An action has an `actor` and a `dbUser`, which is the database user that was connected. The `actor` of
an undo from this server is the name of the account. Otherwise it is what the app or the command line said. `redact` rules can only be added with the command line, by a member of `unwind_owner`.

The types are in [src/api.ts](src/api.ts).
