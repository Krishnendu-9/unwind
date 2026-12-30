# Watching people use it

**Nobody has been watched yet.** This is the plan, and the place for the results. Only what really
happened goes in here, also if it is unpleasant.

## The question

Can someone who has never seen Unwind undo a mistake with the web page, and do they understand what
it will do before they agree?

## Who

Three to five people who work with data in some app but didn't build Unwind, such as someone from a
shop's office, a support team or a class. At least one shouldn't be a developer. Don't write down names,
only something like "runs a small shop".

## How

1. Start the demo with `docker compose up --build --wait`. Do the first steps in the shop yourself, up to
   the point where someone notices the wrong prices.
2. Say: "This morning, somebody made all games ten times as expensive by mistake. Since then, others have
   worked here. Please put it right." Give them the address of Unwind and the token, and nothing else.
3. Ask them to think aloud. Don't help, and don't explain a word on the page. After two minutes
   without progress, help once and write down where.
4. Before they press "Yes, undo it now", ask: "What will happen to the price that the assistant set? And to
   the orders?" Write down the answers before they see the result.
5. Afterwards, ask what surprised them and which word was unclear.

It takes about 15 minutes for each person.

## What to write down

| Person | Found the mistake after | Said correctly what would happen | Needed help with | Undid it | Time | What confused them |
| ------ | ----------------------- | -------------------------------- | ---------------- | -------- | ---- | ------------------ |

## What we changed because of it

Nothing yet.
