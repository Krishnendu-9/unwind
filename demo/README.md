# Demo

A made-up shop: its tables (`schema.sql`), its rules (`rules.sql`) and the development database (`npm run db:up`). The shop itself will be added here (phase 12).

## Can someone undo a mistake without help?

`mistake.js` sets up a shop with one mistake in it. It uses a database of its own, `unwind_demo`, which it deletes and makes again each time.

```
npm run build
npm run db:up
npm run demo:mistake
```

It prints how to start the page. Open the page and sign in, then give this to somebody who isn't a developer. Don't help them, and write down where they hesitate.

> You help out in a small shop. This morning Rahul wanted to change the prices of the shoes, but made a typing mistake: every shoe became ten times as expensive. Please undo that.
>
> Priya noticed one wrong price and typed in a new one, 42. That one is right. Customers who ordered at a wrong price should pay the old price.

Afterwards, `npm run demo:mistake -- check` says whether everything is right.
