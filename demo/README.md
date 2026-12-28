# Demo

A small made-up shop to try Unwind on. The [main page](../README.md#try-it-in-5-minutes) says how to
start it.

| File                 | What it is                                                             |
| -------------------- | ---------------------------------------------------------------------- |
| `schema.sql`         | The shop's tables                                                      |
| `rules.sql`          | What Unwind can't know about them by itself                            |
| `roles.sql`          | One database user for the shop and one for Unwind, with limited rights |
| `src/shop.ts`        | What people do in the shop. Shows how an app labels its actions        |
| `src/server.ts`      | The shop's page                                                        |
| `docker-compose.yml` | Only an empty database, for working on Unwind itself (`npm run db:up`) |

The demo keeps everything in memory. Stopping it and starting it again gives a new shop.

## Can someone undo a mistake without help?

1. Start the demo, open the shop and press **Play the story for me**.
2. Open Unwind from there and sign in.
3. Give this to somebody who isn't a developer. Don't help them, and write down where they hesitate.

> You help out in a small shop. This morning Rahul wanted to change the prices of the shoes, but made a
> typing mistake: every shoe became ten times as expensive. Please undo that.
>
> Priya noticed one wrong price and typed in a new one, 42. That one is right. Customers who ordered at
> a wrong price should pay the old price.

Afterwards, reload the shop. It should look like this:

| Product     | Price | In stock |
| ----------- | ----- | -------- |
| Red shoe    | 40.00 | 22       |
| Blue shoe   | 42.00 | 12       |
| Hiking boot | 90.00 | 8        |
| Sandal      | 20.00 | 39       |
| Straw hat   | 16.00 | 29       |
| Wool scarf  | 18.00 | 21       |

In the latest orders, every red shoe costs 40.00 and the sandal costs 20.00.
