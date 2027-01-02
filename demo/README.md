# Demo

A small made-up shop to try Unwind on. The [main page](../README.md#try-it-in-5-minutes) says how to
start it.

| File                   | What it is                                                             |
| ---------------------- | ---------------------------------------------------------------------- |
| `schema.sql`           | The shop's tables                                                      |
| `rules.sql`            | What Unwind can't know about them by itself                            |
| `roles.sql`            | One database user for the shop and one for Unwind, with limited rights |
| `src/shop.ts`          | What people do in the shop. Shows how an app labels its actions        |
| `src/server.ts`        | The shop's page                                                        |
| `shop.css`, `theme.js` | How the page looks, and its light and dark button                      |
| `icon.png`             | The picture in the top bar and in the browser tab                      |
| `live/`                | The same demo for the internet, with HTTPS and a new shop every hour   |
| `monitoring/`          | The demo with Prometheus and Grafana, and a dashboard for Unwind       |
| `docker-compose.yml`   | Only an empty database, for working on Unwind itself (`npm run db:up`) |

To see how Unwind is doing, start the demo like this and open http://localhost:4682:

```
docker compose -f compose.yaml -f demo/monitoring/compose.yaml up --build --wait
```

For your own Grafana, import `monitoring/grafana/unwind.json`. The alerts are in `monitoring/alerts.yaml`.

The demo keeps everything in memory. Stopping it and starting it again gives a new shop.

The games and consoles are real, to make the shop easy to imagine. Their names belong to their owners, who
have nothing to do with this project. The prices, customers and orders are made up.

## Can someone undo a mistake without help?

1. Start the demo, open the shop and press **Play the story for me**.
2. Open Unwind from there and sign in.
3. Give this to somebody who isn't a developer. Don't help them, and write down where they hesitate.

> You help out in a small shop. This morning the manager wanted to change the prices of the games, but
> made a typing mistake: every game became ten times as expensive. Please undo that.
>
> An assistant noticed one wrong price and typed in a new one, 12. That one is right. Customers who ordered at
> a wrong price should pay the old price.

Afterwards, reload the shop. It should look like this:

| Product               | Price  | In stock |
| --------------------- | ------ | -------- |
| GTA VI                | 80.00  | 22       |
| GTA Vice City         | 12.00  | 12       |
| Red Dead Redemption 2 | 40.00  | 8        |
| Minecraft             | 30.00  | 39       |
| EA Sports FC 26       | 60.00  | 35       |
| God of War Ragnarök   | 50.00  | 18       |
| PS5                   | 490.00 | 29       |

In the latest orders, every GTA VI costs 80.00 and Minecraft costs 30.00.
