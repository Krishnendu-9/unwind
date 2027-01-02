# Unwind

Undo one past action in a PostgreSQL database, and keep everything that was done after it.

At 10:00, a shop's manager makes every game ten times as expensive by mistake. At 11:00, an assistant
sets one of those prices by hand. By noon, customers have ordered at the wrong price. At 15:00, somebody
notices.

A backup from the morning would also remove the orders and the assistant's work. Unwind restores what it
safely can, looks for places where the mistake **spread**, and asks a person when it isn't sure:

![A recording of the demo. A manager makes all games ten times as expensive by mistake, an assistant corrects one price, and two customers order at the wrong price. Unwind shows a preview, asks two questions and undoes only the mistake. The prices are right again, and the assistant's price and the orders are still there.](docs/images/demo.gif)

- **Copied values:** it finds the orders that copied a wrong price, and asks about them in one question.
- **Counters:** stock is corrected by the difference, so later sales still count.
- **No surprises:** if something that matters changed after the preview, nothing is written and you get a
  new preview.
- **An undo can be undone too.**

> Unwind never silently overwrites later work. It tells you what it put back, what it left alone and
> why. It can't see actions that never happened because of the mistake, and it says so.

**Status:** a working first version, tested on PostgreSQL 16, 17 and 18. It hasn't been used in production.

## Try it in 5 minutes

You need [Docker](https://docs.docker.com/get-started/get-docker/) and Git. The first start downloads
and builds everything, which takes a few minutes. After that it takes seconds.

```
git clone https://github.com/bykrishnendu/unwind.git
cd unwind
docker compose up --build --wait
```

Open the made-up shop at **http://localhost:4681** and follow the steps there. You make the mistake
yourself, let the day go on, and undo the mistake in Unwind at http://localhost:4680. The access token
is `demo-token-for-the-shop`.

`docker compose down` stops the demo and leaves no data behind. To put it on the internet for others to
try, see [demo/live](demo/live/README.md).

## Does it work?

A program played 10,000 random days in the shop on real PostgreSQL, each with one mistake. It played
every day a second time without the mistake, undid the mistake in the first shop, and compared the two.
In 6,511 of the days, the mistake had changed something.

- **When later actions had the same outcome either way** (5,939 days), Unwind left no wrong value
  without asking about it. Putting every old value back left hidden errors in 33.7% of these days, and
  skipping every row that was touched later in 5.1%. This shop has three tables, somebody had already
  given Unwind the right rules, and nobody typed in a total by hand.
- **In a made-up company with 18 tables**, it did miss some. With good rules it left a hidden error in
  1.4% of 1,279 such histories, without rules in 10.6%, and with wrong rules in 13.6%. Putting every old
  value back left one in 24.1%.
- **When the mistake decided whether a later action succeeded** (572 days), 84.3% had a hidden error.
  If a customer was deleted by mistake and their order was refused, no undo can bring that order back.
- **In an app that somebody else wrote**, the feed reader Miniflux, it undid "mark everything as read" and
  a deleted category. Nothing in the app was changed for it.
- **Recording has a price.** Small transactions took 0.4 to 2.8 ms longer, and a statement that changes
  10,000 rows took 18 times as long.

[Results](docs/results.md) has all numbers, how they were measured and what they don't show.

## Use it on your own database

Read [the limits](docs/limits.md) first, and try it on a copy of your database.

### Set it up

It isn't published on npm yet, so build it with `npm install` and `npm run build`. Then name the
database, here in PowerShell. Setting up needs a user that may create roles:

```powershell
$env:DATABASE_URL = 'postgres://user:password@localhost:5432/shop'
npx unwind init
npx unwind track products customers orders
npx unwind rules add counter products.stock
npx unwind rules add copy orders.unit_price=products.price via product_id
npx unwind doctor
```

From then on, changes to these tables are recorded. Rules say what the database doesn't know: here,
that stock is counted up and down, and that an order copies the price.

Tell Unwind what the app is doing, so that people can find it later:

```ts
import { runAction } from '@unwind/core';

await runAction(pool, { label: 'New delivery of games', actor: 'an assistant' }, (tx) =>
  tx.query('update products set stock = stock + $1 where id = $2', [20, 1]),
);
```

Other languages can set `unwind.label`, `unwind.actor` and `unwind.source` (to `app`) with
`set_config(…, true)` at the start of the transaction.

The log keeps whole rows. If a table has secrets, keep them out right after you start to track it:

```
npx unwind rules add redact users.password_hash
npx unwind scrub users.password_hash     # takes out what was already logged
```

An undo can't put such values back, and the preview says so.

### Approve the app's own code

Triggers, constraints and defaults run with the rights of whoever changes a row, and so with
Unwind's rights during an undo. If they belong to someone with fewer rights, an undo is refused until
a member of `unwind_owner` has read and approved them:

```
npx unwind trust                                # lists them
npx unwind trust "function public.touch()"      # shows the code, then asks
```

A changed function needs a new approval. Nothing is needed if the same person set up Unwind and owns
the app's tables and functions.

### Undo from the command line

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

People who don't use a terminal can undo a mistake in the browser. Add an account for each person,
and start the page:

```
npx unwind user add asha --role operator   # shows the access token to sign in with, only once
npx unwind serve
```

A `viewer` sees actions and previews, an `operator` can also undo, and an `admin` also manages the
rules. Everything that someone undoes is logged under the name of their account.
`npx unwind user remove asha` ends it at once.

With `--tables products,orders`, a `viewer` or `operator` only sees actions that changed nothing but these
tables, and can only undo what involves no others. `npx unwind user change asha --tables all` changes that.

A token runs out after 90 days. `npx unwind user renew asha` gives a new one, and `--days` chooses another
number. With `npx unwind serve --second-person-over 1000`, an undo of more than 1,000 rows waits until
somebody else has seen the same preview and confirmed it.

People can also sign in with their company's account, if it speaks OpenID Connect, as Google, Microsoft,
Okta and Keycloak do. Then there is no token to hand out or to lose:

```
npx unwind user add asha --role operator --sign-in asha@example.com
npx unwind serve --company https://accounts.google.com --client <id> --address https://unwind.example.com
```

The company's secret for this server goes into the environment variable `UNWIND_CLIENT_SECRET`.

Then open http://127.0.0.1:4680. Only your own computer can reach it. Read
[the limits](docs/limits.md#the-web-page) before you use `--host` to let others in.
After 10 wrong tokens within a minute, an address has to wait. If a server with HTTPS passes the
requests on, name it with `--proxy <address>`, so that Unwind can tell the people behind it apart.
The page uses an [HTTP API](packages/server/README.md) that your own programs can use too. It describes itself
at `/openapi.json`, and there is a [dashboard](demo/README.md) for Grafana.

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

### Let AI suggest the rules

This is optional, and the only place where Unwind uses AI. With many tables, copies and counters are
easy to overlook. A model can look for them. It needs a
[key for Google Gemini](https://aistudio.google.com/apikey), and a free one is enough:

```powershell
$env:GEMINI_API_KEY = 'your key'
npx unwind rules suggest        # shows what it would send, and asks first
npx unwind rules approve 5      # after you have checked suggestion 5
```

It sends the names, types and keys of the tracked tables, and never their data. With a free key,
Google may use what is sent, and people may read it. Name tables after the command to send only those.

A suggestion does nothing until a person approves it, and AI never decides anything during an undo. In
[a small test](docs/results.md#can-an-ai-find-the-copies-and-counters) it found all 30 links in ten
tidy, made-up schemas. Expect it to do worse on a real database.

### Updating

After installing a newer version, run `npx unwind init` again. It keeps the log and the rules.

### Looking after the log

`prune` deletes old actions from the log, `forget` erases one row's data from it, and `scrub` takes out
one column's values. Every command explains itself with `--help`.

To notice if somebody changes the log itself, seal it regularly, such as every hour:

```
npx unwind seal --to seals.txt          # adds one line, and holds no data
npx unwind verify --against seals.txt   # exits with 5 if the log no longer fits
```

Keep that file where nobody with rights on this database can change it. Without it, someone with full
rights could change the log and seal it again. [The limits](docs/limits.md#sealing-the-log) say what
this can't show.

| Exit code | Meaning                                                           |
| --------- | ----------------------------------------------------------------- |
| 0         | Done. For `plan`: there are no questions                          |
| 2         | Wrong usage                                                       |
| 3         | Questions need answers                                            |
| 4         | Something changed after the preview. Nothing was written          |
| 5         | Failed or stopped. For `doctor` and `verify`: a problem was found |

## Read more

- [Design](docs/design.md): how it works
- [Limits](docs/limits.md): what it can't see or do
- [Results](docs/results.md): how often it is right, and what it costs
- [Security](SECURITY.md): who could attack it, what stops them, and the tests that try
- [Decisions](docs/decisions.md): what was chosen, and why
- [Changes](CHANGELOG.md): what is new in each version
- [SQL functions](packages/core/sql/README.md): where the current version of each one is
- [Watching people use it](docs/user-test.md): the plan. Nobody has been watched yet

## Development

You need Node 20.19 or newer, Docker, and Chrome or Edge for the tests of the web page.

```
npm install
npm test
```

`npm test` starts a temporary PostgreSQL 16 container and removes it afterwards.
`npm run test:unit` runs only the tests that don't need Docker. To test on another version, set
`POSTGRES_VERSION` first, in PowerShell with `$env:POSTGRES_VERSION = '18'`.

Random histories check that an undo gives the same data as if the mistake had never happened. See
[docs/results.md](docs/results.md) for how often it does, when it doesn't, and what tracking costs.
`npm run measure` and `npm run bench` repeat the measurements. `npm run coverage` runs the tests and
shows which code they reach.

On Windows, if every test file fails with `Cannot read properties of undefined (reading 'config')`,
the working directory was passed with a lowercase drive letter (`e:\`). Vitest then loads itself
twice. Run the tests from a PowerShell terminal, which corrects the letter.

## Licence

[MIT](LICENSE)

PostgreSQL is a registered trademark of the PostgreSQL Community Association of Canada. Unwind is a
separate project, and the association has not approved or sponsored it.
