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

export default defineConfig({
  test: {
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
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      {
        resolve,
        test: {
          name: 'web',
          include: ['test/web/**/*.test.ts'],
          globalSetup: [...globalSetup, 'test/support/build-page.ts'],
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
      {
        resolve,
        test: {
          name: 'property',
          include: ['test/property/**/*.test.ts'],
          globalSetup,
          testTimeout: 180_000,
          hookTimeout: 60_000,
        },
      },
      {
        resolve,
        test: {
          name: 'concurrency',
          include: ['test/concurrency/**/*.test.ts'],
          globalSetup,
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
      {
        // Only runs through `npm run measure`. It prints the numbers for docs/results.md.
        resolve,
        test: {
          name: 'measure',
          include: ['test/property/**/*.measure.ts'],
          globalSetup,
          testTimeout: 1_800_000,
          hookTimeout: 60_000,
        },
      },
      {
        // Only runs through `npm run bench`. It starts a server of its own, with normal settings.
        resolve,
        test: {
          name: 'bench',
          include: ['test/bench/**/*.measure.ts'],
          testTimeout: 1_800_000,
          hookTimeout: 60_000,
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
