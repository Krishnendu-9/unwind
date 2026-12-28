import { addRule, install, listRules, track } from '@unwind/core';
import { expect, it } from 'vitest';
import { KEY, readSchema, SCHEMAS } from '../links/key.js';
import { createTestDatabase } from '../support/database.js';

// A wrong answer key would make the score of the link test worthless.
it.each(SCHEMAS)('%s: every link in the answer key is a rule that Unwind accepts', async (name) => {
  const { pool, drop } = await createTestDatabase();
  try {
    await pool.query(readSchema(name));
    await install(pool);
    const { rows } = await pool.query<{ table: string; key: string }>(
      `select c.relname as "table", a.attname as key
       from pg_constraint p join pg_class c on c.oid = p.conrelid
       join pg_attribute a on a.attrelid = c.oid and a.attnum = p.conkey[1]
       where p.contype = 'p' and p.connamespace = 'public'::regnamespace`,
    );
    const keys = Object.fromEntries(rows.map(({ table, key }) => [table, key]));
    for (const table of Object.keys(keys)) {
      await track(pool, table);
    }

    const { copies, counters } = KEY[name];
    const joins = copies.map(({ sourceTable, through }) => ({ [through]: keys[sourceTable] }));
    for (const { through, ...copy } of copies) {
      // The old system has no foreign keys to follow, so there the columns are named.
      const way =
        name === 'ledger'
          ? { join: { [through]: keys[copy.sourceTable] ?? '' } }
          : { via: [through] };
      await addRule(pool, { kind: 'copy', ...copy, ...way });
    }
    for (const counter of counters) {
      await addRule(pool, { kind: 'counter', ...counter });
    }
    const rules = await listRules(pool);
    expect(rules).toHaveLength(copies.length + counters.length);
    expect(rules.flatMap(({ join }) => (join ? [join] : []))).toEqual(joins);
  } finally {
    await drop();
  }
});
