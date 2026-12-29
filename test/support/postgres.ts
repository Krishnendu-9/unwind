/** The major version of PostgreSQL that the tests run on. CI runs them on every supported one. */
export const POSTGRES_VERSION = process.env.POSTGRES_VERSION ?? '16';

export const POSTGRES_IMAGE = `postgres:${POSTGRES_VERSION}`;
