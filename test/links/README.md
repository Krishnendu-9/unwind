# Can an AI find the links?

Unwind has to be told which columns are copies of others and which are counters. This test measures
whether an AI model can find them from the names and types of the columns alone. The answer decides
whether Unwind gets such a feature.

**What is tested.** Ten small made-up schemas with 30 links: 19 copies and 11 counters. They also
contain traps, such as columns with the same name that have nothing to do with each other, totals
that are calculated, a schema with nothing to find, and one without foreign keys. The model gets the
tables as SQL, and never any data.

## The pass marks

These were committed before the test was run. They must never change afterwards.

| Links found | Wrong suggestions | What happens                                                                        |
| ----------- | ----------------- | ----------------------------------------------------------------------------------- |
| 24 or more  | 10 or fewer       | Unwind gets a command that suggests rules. A person has to approve each one         |
| 24 or more  | More than 10      | People write the rules. AI may point at columns to look at, but never stores a rule |
| 15 to 23    | Any number        | The same: people write the rules                                                    |
| 14 or fewer | Any number        | No AI in this part, and the README says why                                         |

## The rules of the test

- A copy counts only if the column, its source and the way from one to the other are all right.
  Otherwise the link is missed, and the suggestion is wrong as well.
- Every suggestion that isn't in the answer key is wrong, even if it sounds sensible.
- Each schema is asked about once. Only if no complete answer comes back is it asked again, at most
  twice. After that it counts as nothing found.
- Answers are saved in `answers.json` as they arrive, and a schema with a saved answer is never asked
  about again. If the question changes, the program refuses to add to them.
- If the API rejects a question as invalid, nothing was answered. Only then may the request be
  repaired, in a commit of its own, before the first answer.
- The model, its settings and the words of the question are in [question.ts](question.ts). They are
  fixed too.

## Files

| File                                 | What it holds                                 |
| ------------------------------------ | --------------------------------------------- |
| [schemas](schemas)                   | The tables, exactly as the model sees them    |
| [key.ts](key.ts)                     | The right answers, and a note about each trap |
| [score.ts](score.ts)                 | The pass marks and the scoring                |
| [question.ts](question.ts)           | What the model is asked                       |
| [ask.ts](ask.ts)                     | Asking, and saving the answers                |
| [links.measure.ts](links.measure.ts) | The run itself                                |

`npm run links` asks the model and writes the score into [the results](../../docs/results.md). It
needs access to the Claude API and costs a little money. `npm test` checks the scoring and the answer
key, and never asks a model.

## What the score doesn't say

Ten tidy schemas are not a real database. Real ones are bigger, and their names are worse. We also made
up both the schemas and the answers. A good score means that a suggestion is worth a look, not that it
is right.
