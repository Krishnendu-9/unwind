# Design

How Unwind works, from a change in a table to an undo. The reasons behind each choice are in
[decisions](decisions.md), what it can't do is in [limits](limits.md), and measurements are in
[results](results.md).

```
 your app ──► your tables ──► triggers ──► the log (schema unwind)
                   ▲                            │
                   │                          loader      reads the log, the tables and the rules
                   │                            │
                   │                          planner     decides; no database access
                   │                            │
                   │                          preview     a person answers the questions
                   │                            │
                   └───────── apply ◄───────────┘         locks, decides again, writes, checks
```

| Package                                | What it holds                                                |
| -------------------------------------- | ------------------------------------------------------------ |
| [core](../packages/core/src)           | The log's SQL, the loader, the planner, apply, and all texts |
| [cli](../packages/cli/src)             | The `unwind` command                                         |
| [server](../packages/server/README.md) | The HTTP API                                                 |
| [web](../packages/web/README.md)       | The web page                                                 |
| [ai](../packages/ai/README.md)         | Asks a model for rule suggestions. Only the command uses it  |
| [demo](../demo/README.md)              | The made-up shop                                             |

## Recording

`unwind track` puts triggers on a table. For every changed row they write the whole row before and
after into the log. They run inside the app's own transaction, so a change and its log entry are
saved together or not at all.

All changes of one transaction form one **action**. The app can give it a description and a name with
`runAction`. Without them the action is still recorded, and only says that nobody described it.

The app chooses that name, so it can be wrong. The database user that was connected is written down next
to it, and the app can't choose that.

Three things need extra care:

- **Saving the same value again.** If an assistant saves the price that the manager got wrong, the row
  doesn't change, but the assistant may have agreed with it. Separate triggers note which columns an `UPDATE` named.
- **What triggers don't see.** `TRUNCATE` is blocked on tracked tables. Schema changes are noticed, and
  the preview mentions them.
- **What the log doesn't hold.** A `redact` rule keeps a column out, and `jsonb` can't store everything
  that `json` can. The log then names the column without its value, and the preview says that this value
  can't be put back.

## Deciding

The planner is a plain function. It gets everything that was read, and returns what to write, what to
ask and what to mention. Because it never touches the database, it always gives the same plan for the
same data, and most of its rules can be tested in milliseconds.

| The mistake                         | What the undo does                                     | When it asks instead                                              |
| ----------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------- |
| Changed a value                     | Puts the old value back                                | Someone set the same column later                                 |
| Changed a **counter**               | Reverses the difference and keeps later changes        | The result would be below the minimum                             |
| Changed a value that was **copied** | Corrects the original                                  | Always, about each row that copied it while it was wrong          |
| Deleted a row                       | Puts it back, and rows that others point to come first | Its key or a unique value is taken, or what it belongs to is gone |
| Added a row                         | Removes it                                             | Someone changed it later, or other rows point to it               |
| Changed a primary key               | Nothing by itself                                      | Always                                                            |

**Counters.** Stock is 100. A mistake takes away 40, and then 10 are sold, which leaves 50. The old
value, 100, would bring back items that were sold. Unwind adds the 40 back and gets 90.

**Copies.** An order stores the price on the day it was placed. Nothing in the database says that the
number came from the product, so a person has to say it once, as a rule.

**Rules** say what the database doesn't know: `counter`, `copy`, `ignore` for columns that change by
themselves, and `external` for what stands for something outside, such as a sent email. `redact` is
different: it keeps a secret, such as a password hash, out of the log. Keys and links between tables
need no rule, because PostgreSQL knows them. The preview names changed columns that no rule mentions.

**Suggested rules.** `unwind rules suggest` can ask an AI model for copies and counters. It sees names,
types and keys, and never data. Its answer is checked like any new rule and stored by the role
`unwind_ai`, which can add suggestions and do nothing else. The loader only reads approved rules, so
the planner never sees a suggestion.

**Questions** come in groups: "12 orders copied the wrong value" is one question. The default answer
always leaves the data as it is.

## Undoing

Between the preview and the undo, the app keeps working. So `apply` doesn't trust the preview:

1. It starts one transaction and locks every row involved, always in the same order.
2. It reads everything again and makes the plan again.
3. It compares the two plans by a **fingerprint** that covers every decision. If they differ, nothing
   is written and the person gets a new preview. There are two deliberate exceptions: one more sale
   doesn't matter to a counter, and an order that copied the wrong price after the preview is left
   alone and named in the result.
4. It writes, runs all of the database's own checks, and reads every written row back. If a trigger of
   the app changed one of them, everything is rolled back.
5. It asks the database to record the undo. The database doesn't take its word for it: it compares
   what the log says about this transaction with what the log says about the mistake. Everything must
   be put back or be listed as left alone. After that, the transaction can't change anything more.

If the app needs a row that the undo has locked, or the other way round, the undo gives way and starts
again. It does so before PostgreSQL would cancel anyone's work, also if others were already waiting for
each other when it began. [Limits](limits.md#while-an-undo-runs) names the exceptions.

An undo is an action like any other. It is in the log, and it can be undone too.

## Who may do what

| Role              | May                                                                                                                               |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `unwind_owner`    | Own the log and the triggers, and decide what is recorded (`track`, `redact`) and which code of the app an undo may run (`trust`) |
| `unwind_operator` | Read the log, preview, undo and manage the other rules. It can't edit or delete log entries, or record an undo that didn't happen |
| `unwind_app`      | Report what the app refused, and nothing else                                                                                     |
| `unwind_ai`       | Suggest rules, which do nothing until a person approves them                                                                      |

The app itself needs no role. Its changes are recorded by the triggers, and it can't read or change
the log. To undo something, a user also needs the right to change the app's tables. If a table has
row-level security, the user must be able to see all of its rows. Otherwise Unwind refuses, because a
hidden row looks like a deleted one.

PostgreSQL runs a table's own code, such as a trigger or a check constraint, with the rights of
whoever changes a row. So whoever owns a table could wait for an undo and use the operator's rights.
Unwind therefore looks for code that belongs to someone with fewer rights, and refuses until a member
of `unwind_owner` has approved exactly that version. It looks again after writing, and rolls back if
something was changed meanwhile.
[demo/roles.sql](../demo/roles.sql) shows a complete example.

The web page connects as one `unwind_operator` for everyone, so the server also checks who is asking.
Each person has an account with a random token and a role: `viewer`, `operator` or `admin`. The database
stores only a hash of the token, and the server can look up a token but can't create accounts.

Instead of a token, a person can have an account at the company. Unwind sends the browser there and gets
a signed answer that says who it is. What they may do still comes from the account here, and is looked up
for every request. In between, the browser holds a cookie with a random number, and the server remembers
whose it is.

## Noticing a changed log

Whoever has full rights on a database can change anything in it, also this log. `unwind seal` makes that
visible. It hashes every new entry together with a random number, and makes one hash of all of them and
of the seal before. That last hash is one short line, to keep outside the database.

```
entries ──► hash of each ──► seal 1 ──► seal 2 ──► seal 3
                               │          │          │
                               └── one line each, kept somewhere else
```

`unwind verify` reads everything again and works out the hashes itself. When `forget` erases an entry, it
also erases the random number, so the hash that stays can't be used to guess what the entry said. The
removal gets an entry of its own.

## How we know it works

The main test makes up a random day in a shop with one mistake in it. It plays the day twice, with and
without the mistake, undoes the mistake in the first shop, and compares the two. See
[results](results.md) for what came out.

## The limit that no log can remove

After a customer is deleted by mistake, the shop refuses what they order. Nothing about that order is
saved, so an undo has nothing to bring back. The app can report refusals, so that the preview at least
mentions them. Visitors can cause refusals on purpose, so only so many are kept within an hour.

Research systems such as Retro (2010) and Warp (2011) go further: they record what the application
read and did, and run the affected parts again without the mistake. That needs changes deep in the
application or the system below it. Unwind works with an ordinary PostgreSQL and an ordinary app, and
accepts this limit in return.
