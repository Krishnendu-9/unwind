import type { Pool, PoolClient } from 'pg';

/** PostgreSQL's server_version_num for 16.0. */
export const MIN_SERVER_VERSION_NUM = 160000;

export class UnsupportedServerError extends Error {
  constructor(versionNum: number) {
    super(`Unwind needs PostgreSQL 16 or newer, but server_version_num is ${String(versionNum)}`);
    this.name = 'UnsupportedServerError';
  }
}

export function assertSupportedVersion(versionNum: number): void {
  // Written as "not >=" so that NaN is rejected too.
  if (!(versionNum >= MIN_SERVER_VERSION_NUM)) {
    throw new UnsupportedServerError(versionNum);
  }
}

/** Reads the server version, and throws if Unwind doesn't support it. */
export async function readServerVersion(db: Pool | PoolClient): Promise<number> {
  const { rows } = await db.query<{ version_num: string }>(
    "select current_setting('server_version_num') as version_num",
  );
  const versionNum = Number(rows[0]?.version_num);
  assertSupportedVersion(versionNum);
  return versionNum;
}
