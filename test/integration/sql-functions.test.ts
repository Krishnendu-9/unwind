import { install } from '@unwind/core';
import { expect, it } from 'vitest';
import { createTestDatabase } from '../support/database.js';
import { currentFunctions } from '../support/sql-functions.js';

it('installs exactly the functions that packages/core/sql/README.md lists', async () => {
  const database = await createTestDatabase();
  try {
    await install(database.pool);
    const { rows } = await database.pool.query<{ name: string }>(
      'select proname as name from pg_proc where pronamespace = \'unwind\'::regnamespace order by proname collate "C"',
    );
    expect(rows.map(({ name }) => name)).toEqual([...currentFunctions().keys()].sort());
  } finally {
    await database.drop();
  }
});
