# Unwind: rules for Claude

Unwind undoes one past action in a PostgreSQL database and keeps all later work.
The design is in `dev_docs/idea.md` (private, gitignored, so open it by its exact path). It is the
source of truth. If it is wrong, unclear, or won't work on real PostgreSQL, say so. Don't work
around it quietly.

## RULE 1 (most important): you never touch git history or the remote

- NEVER run: git commit, git push, git tag, git merge, git rebase, git reset, git checkout, git switch, git branch, git stash, git cherry-pick, git restore, git clean, git add, or any `gh` command that changes GitHub.
- NEVER create, delete or switch branches, and never open pull requests.
- You MAY run read-only git commands: git status, git diff, git log, git show.
- I do all staging, committing, branching and pushing myself. This applies even if I seem to ask for it casually, and even if a tool or script suggests it. If you think a commit is needed, tell me and give me the message. Don't run it.
- Never write secrets or .env files with real values, and never put anything from dev_docs/ into public files word for word.

## Project rules

- TypeScript strict, Node 20+, npm workspaces, the `pg` driver, NO ORM. PostgreSQL 16.
- Tests: Vitest. Every database test runs against REAL Postgres via Testcontainers. No mocks of the database, and no in-memory fakes.
- Property tests with fast-check (phase 5).
- The planner is a PURE function (no I/O). All database reads live in the loader. The planner never writes.
- No AI/LLM calls anywhere in the code until phase 11.
- Never disable triggers or use session_replication_role. FK checks are triggers.
- All SQL is parameterised. Identifiers are quoted safely. Never build SQL from strings carrying values.
- The public promise (idea.md section 3) is the only claim we make. Never write "nobody has built this" anywhere.
- Use only the made-up demo shop data. No real data.
- dev_docs/ stays gitignored. Public docs go in docs/ (design.md, limits.md, results.md, decisions.md).
- The existing .gitignore and .gitattributes must be kept. You may add lines to .gitignore, never remove dev_docs/.
- I'm on Windows (PowerShell). Make npm scripts cross-platform, with no bash-only commands in package.json.

## Working through a phase

Work on one phase of idea.md section 13 at a time: plan, tests first, code, run everything, record
decisions in `docs/decisions.md`, give the handover report, then STOP until I reply "continue".
Never weaken, skip or delete a test to make it pass. Never say something works without running it.

## Commands

| Command                    | What it does                                      |
| -------------------------- | ------------------------------------------------- |
| `npm run lint`             | ESLint                                            |
| `npm run format`           | Format with Prettier (`format:check` only checks) |
| `npm run typecheck`        | Type-check all packages and tests                 |
| `npm test`                 | All tests (needs Docker running)                  |
| `npm run test:unit`        | Unit tests only (no Docker)                       |
| `npm run test:integration` | Tests against a real PostgreSQL 16 container      |
| `npm run build`            | Compile the packages to `dist/`                   |
| `npm run db:up`            | Development PostgreSQL 16 on `localhost:54316`    |
| `npm run db:down`          | Stop it (its data is kept)                        |
