# Unwind

An undo tool for one past action in a PostgreSQL database.

**Status: early development.** Unwind records changes to tracked tables, previews an undo, and carries it out. It can be used from code, from the command line or on a web page.

## Using it from the command line

It isn't published yet, so build it first with `npm install` and `npm run build`. Then name the
database, here in PowerShell:

```powershell
$env:DATABASE_URL = 'postgres://user:password@localhost:5432/shop'
npx unwind init
npx unwind track products customers orders
npx unwind rules add counter products.stock
npx unwind rules add copy orders.unit_price=products.price via product_id
npx unwind doctor
```

From then on, changes to these tables are recorded. When something goes wrong:

```
npx unwind log --since 3h      # find the action
npx unwind show 12             # see what it changed
npx unwind plan 12             # preview the undo, changes nothing
npx unwind apply 12            # answer the questions and undo it
```

In a script, save the preview, fill in the answers and pass them on:

```
npx unwind plan 12 --save undo.json
npx unwind apply 12 --answers undo.json --yes
```

### On a web page

People who don't use a terminal can undo a mistake in the browser. Choose an access token and start
the page, here in PowerShell:

```powershell
$env:UNWIND_ADMIN_TOKEN = node -p "crypto.randomUUID()"
$env:UNWIND_ADMIN_TOKEN   # shows it, to sign in with
npx unwind serve
```

Then open http://127.0.0.1:4680. Only your own computer can reach it. Whoever has the token can undo
anything, so read [the limits](docs/limits.md#the-web-page) before you use `--host` to let others in.
The page uses an [HTTP API](packages/server/README.md) that your own programs can use too.

To try it on a made-up shop with one mistake in it, see [demo](demo/README.md).

### Reporting what was refused

If a mistake deletes a customer, their next order is refused and never saved. No undo can bring it
back, but the preview can tell you about it if the app reports refusals:

```ts
import { recordRefusal } from '@unwind/core';

// After the refused transaction has ended:
await recordRefusal(pool, {
  table: 'customers',
  pk: { id: 7 }, // the row that caused the refusal
  label: 'Place an order',
  reason: 'customer not found',
});
```

Other languages can call the SQL function `unwind.record_refusal`. Allow the app's database user to
report with `grant unwind_app to shop_app;`. It can't read or change the log.

### Looking after the log

`prune` deletes old actions from the log, and `forget` erases one row's data from it. Every command
explains itself with `--help`.

| Exit code | Meaning                                                  |
| --------- | -------------------------------------------------------- |
| 0         | Done. For `plan`: there are no questions                 |
| 2         | Wrong usage                                              |
| 3         | Questions need answers                                   |
| 4         | Something changed after the preview. Nothing was written |
| 5         | Failed or stopped. For `doctor`: a problem was found     |

[What Unwind can't see or do](docs/limits.md) is worth reading first.

## Development

You need Node 20.19 or newer, Docker, and Chrome or Edge for the tests of the web page.

```
npm install
npm test
```

`npm test` starts a temporary PostgreSQL 16 container and removes it afterwards.
`npm run test:unit` runs only the tests that don't need Docker.

Random histories check that an undo gives the same data as if the mistake had never happened. See
[docs/results.md](docs/results.md) for how often it does, when it doesn't, and what tracking costs.
`npm run measure` and `npm run bench` repeat the measurements.

Design decisions are recorded in [docs/decisions.md](docs/decisions.md).

On Windows, if every test file fails with `Cannot read properties of undefined (reading 'config')`,
the working directory was passed with a lowercase drive letter (`e:\`). Vitest then loads itself
twice. Run the tests from a PowerShell terminal, which corrects the letter.
