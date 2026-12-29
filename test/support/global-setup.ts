import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';
import { POSTGRES_IMAGE } from './postgres.js';

declare module 'vitest' {
  export interface ProvidedContext {
    adminUrl: string;
  }
}

/** Starts one PostgreSQL container for the whole run. See docs/decisions.md. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  // The container is thrown away afterwards, so its data doesn't have to survive a crash.
  const container = await new PostgreSqlContainer(POSTGRES_IMAGE)
    .withCommand(['postgres', '-c', 'fsync=off'])
    .start();
  project.provide('adminUrl', container.getConnectionUri());
  return async () => {
    await container.stop();
  };
}
