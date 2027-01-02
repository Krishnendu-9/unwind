# @unwind/server

The HTTP API and the web page behind `unwind serve`.

Every address needs the header `Authorization: Bearer <token>`. Bodies and answers are JSON. A program
gets an account of its own, such as `npx unwind user add nightly-check --role viewer`. A `viewer` may
use every address that has no role next to it.

| Address                       | What it does                                                                            |
| ----------------------------- | --------------------------------------------------------------------------------------- |
| `GET /api/me`                 | The name and role of your account, and when its token runs out                          |
| `GET /api/actions`            | Newest first. Takes `limit` (up to 200), `before` (`next` of the last page) and `actor` |
| `GET /api/actions/:id`        | One action with every row it changed                                                    |
| `POST /api/actions/:id/plan`  | The preview, in plain words. Changes nothing                                            |
| `POST /api/actions/:id/apply` | Undoes it. Needs `fingerprint` and `items`, and takes `answers`. Role: `operator`       |
| `GET /api/rules`              | All rules                                                                               |
| `POST /api/rules`             | Adds a rule, such as `{"kind":"counter","table":…,"column":…}`. Role: `admin`           |
| `POST /api/rules/:id/approve` | Uses a suggested or rejected rule. Role: `admin`                                        |
| `POST /api/rules/:id/reject`  | Stops using a rule. Role: `admin`                                                       |

These are outside `/api`. The ones for signing in are for the web page, and apart from the first they only
exist with `unwind serve --company`:

| Address                | What it does                                                                                               |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- |
| `GET /healthz`         | 200 if the process works. Needs no token                                                                   |
| `GET /readyz`          | 200 if the database can be used and is up to date, and otherwise 503. Needs no token                       |
| `GET /openapi.json`    | This API for other tools, as OpenAPI 3.1. Needs no token                                                   |
| `GET /metrics`         | Numbers for Prometheus. Needs the token of any account, such as `unwind user add prometheus --role viewer` |
| `GET /sign-in/options` | Whether people can sign in with the company's account, and whether this browser has. Needs no token        |
| `GET /sign-in/start`   | Sends the browser to the company                                                                           |
| `GET /sign-in/back`    | Where the company sends it back to, with a cookie for the session if all is well                           |
| `POST /sign-in/out`    | Ends the session                                                                                           |

The cookie stands for a token only if the request also has the header `x-unwind-page: 1`, which no other
web site can make a browser send.

Every answer has the header `x-request-id`. After a 500 or 503 it is in the body too, as `requestId`,
and the server's output has the reason under the same number. `unwind serve --log json` writes one JSON
object for each request, warning and error.

For `apply`, take `fingerprint` from the preview and put the `itemIds` of all its questions in
`items`. `answers` gives `keep` or `restore` for the id of a question or of a single item. What has
no answer is kept.

| Status | Meaning                                                                                                                                                          |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200    | Done, or there was nothing to change                                                                                                                             |
| 201    | The rule was added                                                                                                                                               |
| 202    | Not done yet, and nothing changed. The undo is so large that somebody else has to confirm it                                                                     |
| 400    | The request makes no sense                                                                                                                                       |
| 401    | The token is missing or wrong, it has run out, or its account was removed                                                                                        |
| 403    | Your role may not do this, row-level security can hide rows from the server's database user, or an undo would run code that nobody has approved. Nothing changed |
| 404    | There is no such action                                                                                                                                          |
| 409    | Not undone, and nothing changed. `result` says why, and `preview` may have a new preview. For a rule: it already exists                                          |
| 413    | The request is too large: over 64 KB, or 32 MB for `apply`                                                                                                       |
| 422    | The answers can't be carried out, or the action involves too many rows for this server. Nothing changed                                                          |
| 429    | Too many wrong tokens, requests or waiting previews. The header `Retry-After` says how many seconds to wait. Nothing changed                                     |
| 500    | A fault in the server. Its output has the details                                                                                                                |
| 503    | The database can't be reached, isn't ready or refused, or a preview took too long. The server's output has the details                                           |

With `unwind serve --second-person-over <rows>`, a larger undo is answered with 202 and kept as a request
for a day. The preview then has a `request` with who asked (`by`), when (`at`), their `answers`, and
whether it was you (`own`). Another `operator` or `admin` confirms it by sending an `apply` with the same
`fingerprint` and answers. If either differs, it counts as a new request. An answer for a single item
is part of that, so take all `answers` from the `request`.

After a 500 or 503 from `apply`, look at the list of actions, because the undo may have happened.

An address that sends 10 wrong tokens within a minute has to wait until the minute is over, even with
the right token. An account may send 300 requests a minute, and all accounts at one address together
1,200. Wrong tokens are reported in the server's output with the time and the address, but without the
token.

Single actions, previews and undos are worked on two at a time, but only one for the same account. Up to
20 more wait for their turn, and five of these can be for one account. A preview is stopped after 30
seconds, or when the caller closes the connection. An undo never is.
Anything else is answered at once. More than 50,000 changed rows, later changes or copies are left to
the command line.

An action has an `actor` and a `dbUser`, which is the database user that was connected. The `actor` of
an undo from this server is the name of the account. Otherwise it is what the app or the command line said. `redact` rules can only be added with the command line, by a member of `unwind_owner`.

`/metrics` shows how many requests there were and how long they took, what came of undos, who was turned away,
how many wait, and how many connections to the database are busy. [demo/monitoring](../../demo/monitoring) has
a dashboard for Grafana and alerts for Prometheus.

The types are in [src/api.ts](src/api.ts).
