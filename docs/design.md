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

Two things need extra care:

- **Saving the same value again.** If Priya saves the price that Rahul got wrong, the row doesn't
  change, but she may have agreed with it. Separate triggers note which columns an `UPDATE` named.
- **What triggers don't see.** `TRUNCATE` is blocked on tracked tables. Schema changes are noticed, and
  the preview mentions them.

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
value, 100, would bring back shoes that were sold. Unwind adds the 40 back and gets 90.

**Copies.** An order stores the price on the day it was placed. Nothing in the database says that the
number came from the product, so a person has to say it once, as a rule.

**Rules** say what the database doesn't know: `counter`, `copy`, `ignore` for columns that change by
themselves, and `external` for what stands for something outside, such as a sent email. Keys and links
between tables need no rule, because PostgreSQL knows them. The preview names changed columns that no
rule mentions.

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

If the app needs a row that the undo has locked, or the other way round, the undo gives way and starts
again. The app's work is never cancelled for it, as far as we could test.

An undo is an action like any other. It is in the log, and it can be undone too.

## Who may do what

| Role              | May                                                                               |
| ----------------- | --------------------------------------------------------------------------------- |
| `unwind_owner`    | Owns the log and the triggers                                                     |
| `unwind_operator` | Read the log, preview, undo and manage rules. It can't edit or delete log entries |
| `unwind_app`      | Report what the app refused, and nothing else                                     |
| `unwind_ai`       | Suggest rules, which do nothing until a person approves them                      |

The app itself needs no role. Its changes are recorded by the triggers, and it can't read or change
the log. To undo something, a user also needs the right to change the app's tables.
[demo/roles.sql](../demo/roles.sql) shows a complete example.

## How we know it works

The main test makes up a random day in a shop with one mistake in it. It plays the day twice, with and
without the mistake, undoes the mistake in the first shop, and compares the two. See
[results](results.md) for what came out.

## The limit that no log can remove

After a customer is deleted by mistake, the shop refuses what they order. Nothing about that order is
saved, so an undo has nothing to bring back. The app can report refusals, so that the preview at least mentions them.

Research systems such as Retro (2010) and Warp (2011) go further: they record what the application
read and did, and run the affected parts again without the mistake. That needs changes deep in the
application or the system below it. Unwind works with an ordinary PostgreSQL and an ordinary app, and
accepts this limit in return.
