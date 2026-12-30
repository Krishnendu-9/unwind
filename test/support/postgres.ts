/** The major version of PostgreSQL that the tests run on. CI runs them on every supported one. */
export const POSTGRES_VERSION = process.env.POSTGRES_VERSION ?? '16';

/** Exactly these images, so that a test that fails today fails tomorrow too. */
const HASHES: Readonly<Record<string, string>> = {
  16: '8c56a5f8982cf54400049fdfa1887ac6c3894f9a3c2e1c96646a69a7b9751084',
  17: '00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57',
  18: '6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc',
};

export function postgresImage(version: string): string {
  const hash = HASHES[version];
  return `postgres:${version}${hash === undefined ? '' : `@sha256:${hash}`}`;
}

export const POSTGRES_IMAGE = postgresImage(POSTGRES_VERSION);
