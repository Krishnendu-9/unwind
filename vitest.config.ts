import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Tests run against the TypeScript source, so they never see a stale build.
const resolve = {
  alias: {
    '@unwind/ai': fileURLToPath(new URL('./packages/ai/src/index.ts', import.meta.url)),
    '@unwind/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
    '@unwind/demo': fileURLToPath(new URL('./demo/src/index.ts', import.meta.url)),
    '@unwind/server': fileURLToPath(new URL('./packages/server/src/index.ts', import.meta.url)),
  },
};
const globalSetup = ['test/support/global-setup.ts'];

// Some Windows terminals open the folder as `e:\`. Vitest then loads itself twice, and every test
// fails with a message that doesn't help.
const drive = /^[a-z]:/.exec(process.cwd())?.[0];
if (drive !== undefined) {
  throw new Error(
    `Vitest needs a capital letter for the drive. Run this first: cd ${drive.toUpperCase()}${process.cwd().slice(2)}`,
  );
}

// Generous, because these only end a test that hangs. A computer that is busy with something else can
// be ten times slower, and that must not look like a mistake in the code.
const MINUTE = 60_000;
const patient = { hookTimeout: 3 * MINUTE, expect: { poll: { timeout: MINUTE / 2 } } };

export default defineConfig({
  test: {
    coverage: {
      include: ['packages/*/src/**/*.{ts,tsx}', 'demo/src/**/*.ts'],
      reporter: ['text-summary', 'html', 'json-summary'],
    },
    projects: [
      {
        resolve,
        test: {
          name: 'unit',
          include: [
            'packages/*/src/**/*.test.ts',
            'test/bench/**/*.test.ts',
            'test/docs/**/*.test.ts',
            'test/links/**/*.test.ts',
          ],
        },
      },
      {
        resolve,
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          globalSetup,
          testTimeout: 3 * MINUTE,
          ...patient,
        },
      },
      {
        resolve,
        test: {
          name: 'web',
          include: ['test/web/**/*.test.ts'],
          globalSetup: [...globalSetup, 'test/support/build-page.ts'],
          testTimeout: 3 * MINUTE,
          ...patient,
          // Projects with the same number run at the same time, and the others one after another.
          sequence: { groupOrder: 1 },
        },
      },
      {
        resolve,
        test: {
          name: 'property',
          include: ['test/property/**/*.test.ts'],
          globalSetup,
          testTimeout: 10 * MINUTE,
          ...patient,
          sequence: { groupOrder: 2 },
        },
      },
      {
        resolve,
        test: {
          name: 'concurrency',
          include: ['test/concurrency/**/*.test.ts'],
          globalSetup,
          testTimeout: 5 * MINUTE,
          ...patient,
          sequence: { groupOrder: 3 },
        },
      },
      {
        // Only runs through `npm run test:scan`. Two tools that we didn't write attack the server.
        resolve,
        test: {
          name: 'scan',
          include: ['test/scan/**/*.test.ts'],
          globalSetup: [...globalSetup, 'test/support/build-page.ts'],
          testTimeout: 30 * MINUTE,
          ...patient,
        },
      },
      {
        // Only runs through `npm run measure`. It prints the numbers for docs/results.md.
        resolve,
        test: {
          name: 'measure',
          include: ['test/property/**/*.measure.ts'],
          globalSetup,
          testTimeout: 90 * MINUTE,
          hookTimeout: 60_000,
        },
      },
      {
        // Only runs through `npm run bench`. It starts a server of its own, with normal settings.
        resolve,
        test: {
          name: 'bench',
          include: ['test/bench/cost.measure.ts'],
          testTimeout: 1_800_000,
          hookTimeout: 60_000,
        },
      },
      {
        // Only runs through `npm run scale`. It fills a log with ten million entries first.
        resolve,
        test: {
          name: 'scale',
          include: ['test/bench/scale.measure.ts'],
          testTimeout: 90 * MINUTE,
          hookTimeout: MINUTE,
        },
      },
      {
        // Only runs through `npm run links`. It asks an AI model over the internet.
        test: {
          name: 'links',
          include: ['test/links/**/*.measure.ts'],
          testTimeout: 1_800_000,
        },
      },
    ],
  },
});
