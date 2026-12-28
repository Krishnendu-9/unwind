import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    adminUrl: string;
  }
}

/** Starts one PostgreSQL container for the whole run. See docs/decisions.md. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const container = await new PostgreSqlContainer('postgres:16').start();
  project.provide('adminUrl', container.getConnectionUri());
  return async () => {
    await container.stop();
  };
}
