import { cpus } from 'node:os';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { postgresImage } from '../support/postgres.js';
import pg from 'pg';

export interface Server {
  /** Creates an empty database. */
  database: (name: string) => Promise<pg.Pool>;
  /** Runs a command inside the container, where nothing of this computer's network is measured. */
  shell: (command: string) => Promise<string>;
  stop: () => Promise<void>;
}

/**
 * Starts PostgreSQL with its normal settings. The other tests don't wait for the disk, which would
 * make every write look faster than it is.
 */
export async function startServer(): Promise<Server> {
  const container = await new PostgreSqlContainer(postgresImage('16'))
    .withCommand(['postgres'])
    // Docker gives 64 MB, and PostgreSQL needs more when several processes share the work.
    .withSharedMemorySize(1024 ** 3)
    .start();
  const admin = new pg.Pool({ connectionString: container.getConnectionUri() });
  const pools = [admin];
  const { rows } = await admin.query<{ fsync: string }>('show fsync');
  if (rows[0]?.fsync !== 'on') {
    throw new Error('This server does not wait for the disk, so the numbers would be wrong');
  }
  return {
    database: async (name) => {
      await admin.query(`create database ${pg.escapeIdentifier(name)}`);
      const url = new URL(container.getConnectionUri());
      url.pathname = `/${name}`;
      const pool = new pg.Pool({ connectionString: url.href });
      pools.push(pool);
      return pool;
    },
    shell: async (command) => {
      const { exitCode, output } = await container.exec(['sh', '-c', command]);
      if (exitCode !== 0) {
        throw new Error(`${command} failed: ${output}`);
      }
      return output;
    },
    stop: async () => {
      await Promise.all(pools.map((pool) => pool.end()));
      await container.stop();
    },
  };
}

/** What the numbers were measured on. */
export async function describeMachine({ shell }: Server): Promise<string> {
  const processors = (await shell('nproc')).trim();
  const version = /[\d.]+/.exec(await shell('postgres --version'))?.[0] ?? '';
  return `PostgreSQL ${version} with its default settings, in Docker with ${processors} processors of a ${cpus()[0]?.model.trim() ?? 'computer'}, and Node ${process.versions.node}`;
}
