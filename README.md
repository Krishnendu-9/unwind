# Unwind

An undo tool for one past action in a PostgreSQL database.

**Status: early development.** Unwind records changes to tracked tables, previews an undo, and carries it out. So far it can only be used from code. There is no command-line tool yet.

## Development

You need Node 20.19 or newer, and Docker.

```
npm install
npm test
```

`npm test` starts a temporary PostgreSQL 16 container and removes it afterwards.
`npm run test:unit` runs only the tests that don't need Docker.

Random histories check that an undo gives the same data as if the mistake had never happened. See
[docs/results.md](docs/results.md) for how often it does, and when it doesn't.

Design decisions are recorded in [docs/decisions.md](docs/decisions.md).

On Windows, if every test file fails with `Cannot read properties of undefined (reading 'config')`,
the working directory was passed with a lowercase drive letter (`e:\`). Vitest then loads itself
twice. Run the tests from a PowerShell terminal, which corrects the letter.
