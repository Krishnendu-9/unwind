# The demo on the internet

The same made-up shop as in the [main page](../../README.md#try-it-in-5-minutes), for visitors who don't
want to install anything. It has HTTPS, and everything in it is thrown away at every full hour.

## Host it

You need a small Linux server with 2 GB of memory and [Docker](https://docs.docker.com/engine/install/),
and two names that point at it, such as `shop.example.org` and `unwind.example.org`. Ports 80 and 443 have
to be open, and nothing else except what you need to sign in to the server.

```
git clone https://github.com/bykrishnendu/unwind.git
cd unwind/demo/live
cp .env.example .env        # then write your two names into it
docker compose up --build --wait
```

Caddy gets the certificates by itself. It can take a minute until the first page opens.

To update, run `git pull` and then the last command again. `docker compose logs renew` shows when a new shop
opened, and `docker compose down` stops everything.

To try it on your own computer first, use `shop.localhost` and `unwind.localhost`. Your browser will warn
you, because nobody but your computer vouches for these certificates.

## What protects it

Everybody gets the same access token, so this is not how to run Unwind for real work.

| Somebody tries to              | What happens                                                                                                             |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| ruin the shop for the others   | It is new again at the full hour. Until then, everything can be undone, which is the point of the demo.                  |
| write something nasty into it  | Visitors can only choose from lists and type numbers.                                                                    |
| fill the disk or the memory    | The database lives in memory and has a limit. One address may make 30 changes a minute, and all together 2,000 an hour.  |
| reach the database             | It is in a network without a way in or out. Only the web server can be reached.                                          |
| break out of the shop's server | It runs without rights, can't write files, and can't reach the internet. The user it signs in with can't change the log. |

All visitors share one account of Unwind, and with it its limits: 300 requests a minute, one preview at a
time and five more that wait. That is enough for a handful of people at once, and not for a crowd.
