# Security

Unwind keeps a copy of old data and can change tables, so it is worth attacking. This page says who
could try what, what stops them, and which test tries it. The tests run against a real PostgreSQL.

## Report a problem

Please don't open a public issue. Use **Report a vulnerability** on the repository's _Security_ tab, and
say what you did and what happened. Unwind is a working first version that hasn't been used in
production, and only the newest version gets fixes.

## Who is trusted

| Who                                        | Trusted with                                                                        |
| ------------------------------------------ | ----------------------------------------------------------------------------------- |
| A superuser, and members of `unwind_owner` | Everything. They can change the log, but not without a trace once it is sealed      |
| Members of `unwind_operator`               | Reading the log and undoing. They can't rewrite the log or decide what is recorded  |
| Accounts of the web page                   | What their role allows, in the tables that they may see                             |
| The app                                    | Saying who did something and why. It is written down next to the real database user |
| Everyone else                              | Nothing. That includes the app's users, the owners of its tables and the AI model   |

## Attacks

### From the network

| Someone tries to                                    | What stops them                                               | Test                                                                                                                   |
| --------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| use the API without signing in                      | Every address asks for the token, even one that doesn't exist | [refuses every API path without the right token, and says nothing about the database](test/integration/server.test.ts) |
| guess a token                                       | Tokens are random, and 10 wrong ones a minute are the limit   | [stops an address that guesses the token, and says so once](test/integration/server.test.ts)                           |
| get around that limit with many guesses at once     | A guess counts before it is looked up                         | [cannot be found out by guessing many tokens at the same moment](test/integration/accounts.test.ts)                    |
| get around it with a made-up address                | Only a proxy that was named is believed                       | [believes only a proxy that it was told about who is asking](test/integration/server.test.ts)                          |
| learn about the database from an error              | Only the server's own log has the reason                      | [tells strangers nothing about it, and the log everything: %s](test/integration/server.test.ts)                        |
| lock others out from a web site they visit          | Requests without a token don't count                          | [does not count requests without a token, which any web site can make a browser send](test/integration/server.test.ts) |
| use a signed-in person's browser, or frame the page | No access for other sites, and a strict content policy        | [serves the page to anyone, and does not let other sites use it](test/integration/server.test.ts)                      |
| find tokens in a stolen database                    | Only hashes are stored                                        | [have long random tokens, which the database never sees](test/integration/accounts.test.ts)                            |

### Through the company's account

| Someone tries to                              | What stops them                                                               | Test                                                                                                                       |
| --------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| sign in with an account that isn't known here | The company says who somebody is, and only accounts here say what they may do | [lets in nobody who has no account, and tells the owner of the server who tried](test/integration/company-sign-in.test.ts) |
| make up the company's answer                  | Its signature is checked                                                      | [does not accept an answer that somebody else signed](test/integration/company-sign-in.test.ts)                            |
| sign somebody in as another person            | Only the browser that asked can use the answer                                | [does not accept an answer that another browser asked for](test/integration/company-sign-in.test.ts)                       |
| use an answer again                           | It counts once                                                                | [accepts an answer only once](test/integration/company-sign-in.test.ts)                                                    |
| use the cookie from another site              | It only counts together with a header that other sites can't send             | [does nothing for a request that another site could have sent](test/integration/company-sign-in.test.ts)                   |
| read the cookie with a script                 | Browsers keep it from scripts                                                 | [gives a session in a cookie that no script and no other site can use](test/integration/company-sign-in.test.ts)           |
| use a session that was left open              | It ends after an hour without use, and after eight in any case                | [ends a session that nobody used for an hour](packages/server/src/sessions.test.ts)                                        |
| go on after signing out                       | The server forgets the session                                                | [ends when the person signs out, also for a copy of the cookie](test/integration/company-sign-in.test.ts)                  |

### With an account

| Someone tries to                               | What stops them                                               | Test                                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| do more than their role allows                 | The server checks the role before it reads the request        | [depends on its role](test/integration/accounts.test.ts)                                                                    |
| look at tables that it may not see             | An action that changed one of them looks as if there was none | [only sees actions that changed nothing else, and cannot tell that there are others](test/integration/table-access.test.ts) |
| find out more about them through a preview     | It is refused if the undo would involve them                  | [gets no preview if the undo would involve copies in another table](test/integration/table-access.test.ts)                  |
| undo something in a colleague's name           | The name comes from the account                               | [is written down under its own name, and nobody can choose another](test/integration/accounts.test.ts)                      |
| use a token that was forgotten                 | It runs out after 90 days unless someone chose otherwise      | [ends when its time is over, without keeping others in the same office out](test/integration/accounts.test.ts)              |
| undo very much alone                           | If the server is told to, somebody else has to confirm it     | [waits until someone else confirms it](test/integration/second-person.test.ts)                                              |
| confirm something else than was asked for      | It only counts with the same preview and the same answers     | [needs both to agree on single rows too](test/integration/second-person.test.ts)                                            |
| go on after being removed                      | Every request looks the account up                            | [ends the moment the account is removed](test/integration/accounts.test.ts)                                                 |
| keep the server busy with large previews       | One at a time for each account, and only while someone waits  | [of one account leave a place for everybody else](test/integration/server.test.ts)                                          |
| take every connection with lists of actions    | They have a queue of their own, smaller than the pool         | [leaves connections for everything else, however many people ask for it](test/integration/action-list.test.ts)              |
| start slow previews and leave                  | The database stops working on them                            | [stops in the database as soon as the caller leaves](test/integration/server.test.ts)                                       |
| send very many requests                        | Limits for each account and each address                      | [slows down whoever has the token too, from wherever it is used](test/integration/server.test.ts)                           |
| fill its memory                                | Limits on rows and on the size of a request                   | [is refused where nothing large is needed](test/integration/attacks.test.ts)                                                |
| approve one thing and have another carried out | An undo only counts for the preview that was seen             | [changes nothing and sends a new preview if something changed meanwhile](test/integration/server.test.ts)                   |

### Through the app and its database

| Someone tries to                                       | What stops them                                                     | Test                                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| rewrite or read the log as the app                     | The app's user has no rights on it                                  | [the app role cannot run: %s](test/integration/roles.test.ts)                                                              |
| add changes to an older action                         | PostgreSQL's transaction number decides, not the app                | [does not let an app attach its writes to an older action](test/integration/capture.test.ts)                               |
| run a script in the page through a name                | The page shows it as text                                           | [shows text from the database as text](test/web/undo.test.ts)                                                              |
| control the terminal or fake its output through a name | Nothing but text leaves the command line                            | [cannot do it with any command](test/integration/attacks.test.ts)                                                          |
| fill the log with reports of refusals                  | 10,000 an hour are kept, and shortened                              | [are no longer kept, and the preview says that some are missing](test/integration/refusals.test.ts)                        |
| have a trigger or constraint run with Unwind's rights  | Such code has to be approved first                                  | [is not run: %s](test/integration/foreign-code.test.ts)                                                                    |
| replace it after the approval                          | An approval counts for one version, and is checked again at the end | [does not help if the code is replaced while the undo runs, even if it is put back](test/integration/foreign-code.test.ts) |
| hide part of the code from the person who approves it  | Lines end where they do for PostgreSQL                              | [cannot pass it off as part of a comment](test/integration/attacks.test.ts)                                                |
| hide it with invisible characters                      | They are shown as numbers, with a warning                           | [cannot use characters that nobody sees](test/integration/attacks.test.ts)                                                 |

### With the operator's connection to the database

| Someone tries to                                   | What stops them                                           | Test                                                                                                               |
| -------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| edit or delete log entries                         | The operator may only read them                           | [the operator role can read the log but not rewrite it](test/integration/roles.test.ts)                            |
| record an undo that didn't happen                  | The database compares it with its own log                 | [is refused if the plan is real but was not carried out](test/integration/finish-undo.test.ts)                     |
| make an account for later                          | Only `unwind_owner` can                                   | [can only be managed by the owner of the log](test/integration/accounts.test.ts)                                   |
| bring secrets into the log                         | Only `unwind_owner` decides what stays out                | [can only be added, approved or rejected by whoever decides what is recorded](test/integration/unrecorded.test.ts) |
| find a right that a later version gave by accident | A list of every right, which has to be changed on purpose | [finds only the ones on this list](test/integration/attacks.test.ts)                                               |
| slip own code into Unwind's functions              | They only look for names where nobody else can create any | [cannot slip own code into functions that run with more rights](test/integration/attacks.test.ts)                  |

### With full rights on the database

Nothing can stop these. `unwind verify` shows them, if the log was sealed before.

| Someone tries to                             | What shows it                                            | Test                                                                                                                        |
| -------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| change, delete or add log entries afterwards | Each seal covers a hash of every entry                   | [is noticed: %s](test/integration/seal.test.ts)                                                                             |
| seal the changed log again                   | The seal no longer fits the line that was kept elsewhere | [is noticed even after making new seals for everything, but only with a line kept elsewhere](test/integration/seal.test.ts) |
| change who asked for or confirmed an undo    | It is sealed with the undo                               | [cannot be changed without being noticed: %s](test/integration/seal.test.ts)                                                |
| pass it off as a `forget` or `prune`         | Every removal is listed, and the numbers have to fit     | [cannot be used to hide a number that is wrong](test/integration/seal.test.ts)                                              |
| find out what `forget` erased from its hash  | The random part of the hash is erased too                | [leaves nothing to find out what it was](test/integration/seal.test.ts)                                                     |

### Through the AI model

| Someone tries to                 | What stops them                                  | Test                                                                                                 |
| -------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| have it change what an undo does | It can only suggest. A person approves each rule | [cannot change what an undo does until a person approves them](test/integration/suggestions.test.ts) |
| get data out through it          | It is sent names and types, never what rows hold | [describe only tracked tables, and never what they hold](test/integration/suggestions.test.ts)       |

### By tools that we didn't write

Before every change is merged, [Schemathesis](https://schemathesis.readthedocs.io) sends about a thousand
made-up requests to the API, and [ZAP](https://www.zaproxy.org) tries its known attacks on the API and the
page, both as an admin. Neither may find anything, the server may not report a fault, and the log has to match
its seals afterwards. To try it: `npm run test:scan`. What ZAP mentions and we left as it is stands with its
reason in [test/scan/zap.test.ts](test/scan/zap.test.ts).

No person outside this project has tested its security yet.

## What it doesn't protect against

- **Someone with full rights, before the next seal.** A superuser or a member of `unwind_owner` can change what `unwind seal` hasn't covered yet, or stop the recording. Someone who controls the server can also show one thing to `unwind verify` and another to everyone else.
- **Someone with the server's database password.** They can read the whole log and undo anything under any name. Only the database user is certain then.
- **An approved account that means harm.** One `operator` can undo anything alone, unless you use `--second-person-over`. It is logged and can be undone again.
- **A lost token.** It works until it runs out, or until the account is renewed or removed. With your company's account there is none to lose.
- **Whoever runs your company's accounts.** With `--company`, they decide who somebody is, and can sign in as anyone who has an account here with `--sign-in`.
- **A flood of requests from many addresses.** That is work for the server in front.
- **Code that looks harmless.** Unwind shows it exactly, but a person has to understand it. Letters of different alphabets can look the same.

[Limits](docs/limits.md) has the details.

## Set it up safely

- Let the app connect with a user that doesn't own its tables, and Unwind with a user in `unwind_operator`. [demo/roles.sql](demo/roles.sql) shows both. Neither should be a superuser.
- Right after you track a table with passwords or similar columns, add a `redact` rule for each of them. Then run `unwind scrub`, which takes out what was logged in between.
- If others should reach the web page, put a server with HTTPS in front and name it with `--proxy`.
- Give everyone an account of their own, with the lowest role that is enough. Start the page with `--second-person-over 1000`, or another number, if nobody should undo that many rows alone.
- Run `unwind seal --to <file>` every hour with a user in `unwind_operator`, and keep the file on another computer. Run `unwind verify --against <file>` from time to time.
- Run `unwind doctor` regularly. It says what isn't recorded and which code waits for approval.
