# Decisions

Each entry says what was chosen, what else was considered, and why.

## Phase 0: skeleton

### 1. Support Node 20, and accept slightly older tools

**Chosen:** Vitest 4, Testcontainers 11 and TypeScript 6.0. **Alternatives:** Vitest 5 and Testcontainers 12, which need Node 22, and TypeScript 7.
**Why:** the project promises Node 20.19 or newer, so CI runs on Node 20 and 24. TypeScript stays on 6.0 because typescript-eslint doesn't support 7 yet, and the type-aware lint rules catch mistakes such as a forgotten `await` on a query.

### 2. One PostgreSQL container per test run, one database per test file

**Chosen:** start a single container, then create a fresh database for each test file. **Alternatives:** a container per file, or one shared database that is cleaned between tests.
**Why:** a container takes seconds to start and a database takes well under one. Separate databases mean test files can't affect each other's tables. Roles are shared by the whole server, so tests that create roles will need extra care.

### 3. Never fake the database: separate the logic from the query

**Chosen:** put decisions in pure functions with unit tests, and test the code that runs SQL only against real PostgreSQL. **Alternative:** pass a fake connection to the code under test.
**Why:** a fake only proves that the code matches our idea of PostgreSQL. The version check is the first example: `assertSupportedVersion` is pure, and `readServerVersion` runs the query.

### 4. Refuse servers older than PostgreSQL 16

**Chosen:** check the version and stop with a clear error. **Alternative:** try to run, and fail later on whatever is missing.
**Why:** we only test on 16, so running on an older server would be an untested claim about someone's data.

### 5. Tests and type checks read the TypeScript source, not the build

**Chosen:** map `@unwind/core` to its source files for tests and type checking. **Alternative:** build first, then test the output.
**Why:** a forgotten build can't make tests pass or fail on old code. CI also runs the real build, so a broken build is still caught.

### 6. The development database uses port 54316, on this machine only

**Chosen:** publish on `127.0.0.1:54316`. **Alternative:** the usual 5432 on all network interfaces.
**Why:** 5432 is often taken by another project, and a database with a known password shouldn't be reachable from the network.
