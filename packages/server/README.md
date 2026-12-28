# @unwind/server

The HTTP API and the web page behind `unwind serve`.

Every address needs the header `Authorization: Bearer <token>`. Bodies and answers are JSON.

| Address                       | What it does                                                             |
| ----------------------------- | ------------------------------------------------------------------------ |
| `GET /api/actions`            | Newest first. Takes `limit` (up to 200), `before` (an id) and `actor`    |
| `GET /api/actions/:id`        | One action with every row it changed                                     |
| `POST /api/actions/:id/plan`  | The preview, in plain words. Changes nothing                             |
| `POST /api/actions/:id/apply` | Undoes it. Needs `fingerprint`, `items` and `actor`, and takes `answers` |
| `GET /api/rules`              | All rules                                                                |
| `POST /api/rules`             | Adds a rule, such as `{"kind":"counter","table":…,"column":…}`           |
| `POST /api/rules/:id/approve` | Uses a suggested or rejected rule. Takes `by`                            |
| `POST /api/rules/:id/reject`  | Stops using a rule                                                       |

For `apply`, take `fingerprint` from the preview and put the `itemIds` of all its questions in
`items`. `answers` gives `keep` or `restore` for the id of a question or of a single item. What has
no answer is kept.

| Status | Meaning                                                                                                                 |
| ------ | ----------------------------------------------------------------------------------------------------------------------- |
| 200    | Done, or there was nothing to change                                                                                    |
| 201    | The rule was added                                                                                                      |
| 400    | The request makes no sense                                                                                              |
| 401    | The token is missing or wrong                                                                                           |
| 404    | There is no such action                                                                                                 |
| 409    | Not undone, and nothing changed. `result` says why, and `preview` may have a new preview. For a rule: it already exists |
| 422    | The answers can't be carried out. Nothing changed                                                                       |
| 500    | A fault in the server. Its output has the details                                                                       |
| 503    | The database can't be reached, isn't ready or refused.                                                                  |

After a 500 or 503 from `apply`, look at the list of actions, because the undo may have happened.

The types are in [src/api.ts](src/api.ts).
