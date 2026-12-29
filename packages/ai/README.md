# @unwind/ai

Asks Google's Gemini which columns are copies and which are counters, for `unwind rules suggest`.
This is the only part of Unwind that uses AI, and everything else works without it.

- It gets a description of the tables with names, types and keys, and never any data.
- It returns suggestions. The command stores them, and they do nothing until a person approves them.
- The model, its settings and the words in [question.ts](src/question.ts) are the ones that were
  [tested](../../test/links/README.md). If you change them, run that test again.
