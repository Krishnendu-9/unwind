import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { formatTime, toText, type RenderOptions } from './planner/render.js';
import { inTransaction } from './transaction.js';

export interface Seal {
  id: number;
  /** When it was made, to the microsecond. */
  at: string;
  /** How many log entries it covers. */
  entries: number;
  /** Depends on everything under this seal and all seals before it. */
  hash: string;
}

/** What is known about a seal from outside the database. */
export type KeptSeal = Pick<Seal, 'id' | 'hash'>;

export interface SealReport {
  seals: number;
  /** Entries under all seals, with those that were removed since. */
  entries: number;
  /** When the newest seal was made. Null if there is none. */
  at: string | null;
  /** The newest seal that was compared with a line kept elsewhere. Null if none was. */
  checkedUpTo: number | null;
  /** Entries that no seal covers yet. */
  waiting: number;
  /** What `prune`, `forget` and `scrub` say they removed or changed, oldest first. */
  removals: {
    kind: string;
    what: string;
    by: string;
    dbUser: string;
    at: string;
    entries: number;
  }[];
  /** Signs that something else changed the log. Empty if all is well. */
  problems: string[];
}

const LINE = /^unwind-seal (\d+) (\S+) (\d+) ([0-9a-f]{64})$/;

/** One line that says everything about a seal, to keep outside the database. */
export function sealLine({ id, at, entries, hash }: Seal): string {
  return `unwind-seal ${id} ${at} ${entries} ${hash}`;
}

/** Reads such lines, and skips all others. */
export function readSealLines(text: string): Seal[] {
  const seals = text.split(/\r?\n/).flatMap((line) => {
    const [, id, at = '', entries, hash = ''] = LINE.exec(line.trim()) ?? [];
    return id === undefined ? [] : [{ id: Number(id), at, entries: Number(entries), hash }];
  });
  if (seals.length === 0) {
    throw new Error('This holds no seals. unwind seal prints the lines that belong here.');
  }
  return seals;
}

/** Seals everything that is new. Returns the newest seal, which is null if the log is empty. */
export async function sealLog(
  pool: Pool,
  { step = 100_000 }: { step?: number } = {},
): Promise<{ seal: Seal | null; added: number }> {
  let added = 0;
  for (let more = true; more;) {
    const row = await inTransaction(
      pool,
      async (tx) => {
        const { rows } = await tx.query<{ added: string; more: boolean }>(
          'select added, more from unwind.add_seal($1)',
          [step],
        );
        return rows[0];
      },
      'isolation level read committed',
    );
    added += Number(row?.added);
    more = row?.more ?? false;
  }
  const { rows } = await pool.query<Seal>(
    `select id::int as id, unwind.exact_time(created_at) as at, entries::int as entries,
            encode(hash, 'hex') as hash
     from unwind.seal order by id desc limit 1`,
  );
  return { seal: rows[0] ?? null, added };
}

/** Finds seals that aren't the ones that were kept. Much faster than checking the whole log. */
export async function compareSeals(
  db: Pool | PoolClient,
  kept: readonly KeptSeal[],
): Promise<string[]> {
  const { rows } = await db.query<{ id: number; hash: string }>(
    `select id::int as id, encode(hash, 'hex') as hash from unwind.seal where id = any ($1::bigint[])`,
    [kept.map(({ id }) => id)],
  );
  const found = new Map(rows.map(({ id, hash }) => [id, hash]));
  return kept.flatMap(({ id, hash }) => {
    const here = found.get(id);
    if (here === hash) {
      return [];
    }
    return here === undefined
      ? [`Seal ${id} is missing. It was kept outside the database, so it did exist.`]
      : [`Seal ${id} is not the one that was kept outside the database. The log was sealed again.`];
  });
}

/**
 * Checks that the log still says what was sealed. All hashes are worked out here and not by the
 * database, whose functions could have been replaced. Without `kept`, this can't notice someone who
 * changed the log and then made all seals again.
 */
export async function verifyLog(
  pool: Pool,
  { kept = [] }: { kept?: readonly KeptSeal[] } = {},
): Promise<SealReport> {
  return inTransaction(
    pool,
    async (tx) => {
      const problems = await compareSeals(tx, kept);
      const seals = await checkSeals(tx, problems);
      await checkEntries(tx, problems);
      await findAdditions(tx, problems);
      const removals = await checkRemovals(tx, seals, problems);
      const { rows } = await tx.query<{ waiting: number }>(
        `select count(*)::int as waiting from unwind.log_entry e
         where not exists (select from unwind.sealed_entry s
           where s.source = e.source and s.entry_id = e.id and s.salt is not null)`,
      );
      return {
        seals: seals.length,
        entries: seals.reduce((sum, seal) => sum + Number(seal.entries), 0),
        at: seals.at(-1)?.at ?? null,
        checkedUpTo: kept.reduce<number | null>((most, { id }) => Math.max(most ?? 0, id), null),
        waiting: rows[0]?.waiting ?? 0,
        removals,
        problems,
      };
    },
    'isolation level repeatable read read only',
  );
}

interface SealRow {
  id: string;
  entries: string;
  entriesHash: string;
  oldestOpen: string | null;
  server: string;
  at: string;
  hash: string;
  emptied: boolean;
}

/** Whether every seal fits its list of entries and the seal before it. */
async function checkSeals(tx: PoolClient, problems: string[]): Promise<SealRow[]> {
  const { rows: seals } = await tx.query<SealRow>(
    `select id::text, entries::text, encode(entries_hash, 'hex') as "entriesHash",
            oldest_open::text as "oldestOpen", server, unwind.exact_time(created_at) as at,
            encode(hash, 'hex') as hash, emptied_in is not null as emptied
     from unwind.seal order by seal.id`,
  );
  const lists = new Map<string, { hash: ReturnType<typeof createHash>; entries: number }>();
  const entries = readInParts<{ seal: string; source: string; id: string; digest: Buffer }>(
    tx,
    `select seal_id::text as seal, source, entry_id::text as id, digest from unwind.sealed_entry
     order by seal_id, source collate "C", entry_id`,
  );
  for await (const part of entries) {
    for (const { seal, source, id, digest } of part) {
      let list = lists.get(seal);
      if (!list) {
        list = { hash: createHash('sha256'), entries: 0 };
        lists.set(seal, list);
      }
      list.hash.update(`${source} ${id} `).update(digest);
      list.entries += 1;
    }
  }
  let previous = '';
  for (const [index, seal] of seals.entries()) {
    const { id, entries, entriesHash, oldestOpen, server, at, hash, emptied } = seal;
    const text = [id, previous, entries, entriesHash, oldestOpen ?? '', server, at].join('|');
    if (
      Number(id) !== index + 1 ||
      createHash('sha256').update(`unwind seal|${text}`).digest('hex') !== hash
    ) {
      problems.push(`Seal ${id} was changed, or the one before it was changed or removed.`);
    }
    const list = lists.get(id);
    lists.delete(id);
    if (list ? list.hash.digest('hex') !== entriesHash : !emptied) {
      problems.push(`Seal ${id} no longer fits its list of ${entries} entries.`);
    }
    previous = hash;
  }
  for (const id of lists.keys()) {
    problems.push(`Seal ${id} is missing, but its list of entries is still there.`);
  }
  return seals;
}

/** Whether every sealed entry still says the same. */
async function checkEntries(tx: PoolClient, problems: string[]): Promise<void> {
  for (const source of Object.keys(NAMES)) {
    const entries = readInParts<{
      id: string;
      digest: Buffer;
      salt: string;
      text: string | null;
      at: string;
    }>(
      tx,
      `select s.entry_id::text as id, s.digest, s.salt::text, e.text, unwind.exact_time(l.created_at) as at
       from unwind.sealed_entry s
       left join unwind.log_entry e on e.source = $1 and e.id = s.entry_id
       left join unwind.seal l on l.id = s.seal_id
       where s.source = $1 and s.salt is not null`,
      [source],
    );
    for await (const part of entries) {
      for (const { id, digest, salt, text, at } of part) {
        const name = `${NAMES[source] ?? source} ${id}`;
        if (text === null) {
          problems.push(`${name} was deleted after it was sealed on ${formatTime(at, undefined)}.`);
        } else if (
          !createHash('sha256')
            .update(Buffer.from(salt.replaceAll('-', ''), 'hex'))
            .update(text)
            .digest()
            .equals(digest)
        ) {
          problems.push(
            `${name}${source === 'change' ? describeChange(text) : ''} is not what was sealed on ${formatTime(at, undefined)}.`,
          );
        }
      }
    }
  }
}

const NAMES: Partial<Record<string, string>> = {
  action: 'Action',
  change: 'Change',
  undo: 'Undo',
  event: 'Event',
  removal: 'Removal',
  confirmation: 'Confirmation',
};

function describeChange(text: string): string {
  const [, , action, table, , pk] = JSON.parse(text) as unknown[];
  return ` (action ${String(action)}, ${String(table)} ${JSON.stringify(pk)})`;
}

/** What was added to a time that was already sealed. */
async function findAdditions(tx: PoolClient, problems: string[]): Promise<void> {
  const { rows } = await tx.query<{ problem: string }>(
    `select format('Change %s was added to action %s after that was sealed.', c.id, c.action_id) as problem
     from unwind.change c
     where not exists (
         select from unwind.sealed_entry s where s.source = 'change' and s.entry_id = c.id)
       and exists (
         select from unwind.sealed_entry s
         where s.source = 'action' and s.entry_id = c.action_id and s.salt is not null)
     union all
     -- Its transaction had ended before an earlier seal, which would have covered it.
     select format('Action %s was added later. It claims a transaction from before seal %s.', a.id, e.id)
     from unwind.action a
     left join unwind.sealed_entry s
       on s.source = 'action' and s.entry_id = a.id and s.salt is not null
     left join unwind.seal own on own.id = s.seal_id
     cross join lateral (
       select l.id, l.oldest_open from unwind.seal l
       where (own.id is null or l.id < own.id) and l.oldest_open is not null
         and l.server = coalesce(own.server, (select system_identifier::text from pg_control_system()))
       order by l.id desc limit 1
     ) e
     where a.txid < e.oldest_open
     union all
     -- An undo is written down by the same transaction that carries it out.
     select format('Undo %s was added after its action %s was sealed.', r.id, r.undo_action_id)
     from unwind.undo_run r
     join unwind.sealed_entry a
       on a.source = 'action' and a.entry_id = r.undo_action_id and a.salt is not null
     where not exists (
       select from unwind.sealed_entry s
       where s.source = 'undo' and s.entry_id = r.id and s.seal_id <= a.seal_id)
     union all
     -- So is its confirmation by a second person.
     select format('Confirmation %s was added after its undo %s was sealed.', q.id, q.undo_run_id)
     from unwind.undo_request q
     join unwind.sealed_entry u
       on u.source = 'undo' and u.entry_id = q.undo_run_id and u.salt is not null
     where not exists (
       select from unwind.sealed_entry s
       where s.source = 'confirmation' and s.entry_id = q.id and s.seal_id <= u.seal_id)
     union all
     select format('Action %s does not agree with the undos in the log about what it undid.', a.id)
     from unwind.action a
     where a.undoes_action_id is distinct from (
       select r.target_action_id from unwind.undo_run r
       where r.undo_action_id = a.id and r.status = 'applied')`,
  );
  for (const { problem } of rows) {
    problems.push(problem);
  }
}

/** Every entry that was removed must belong to a removal, and the numbers must fit. */
async function checkRemovals(
  tx: PoolClient,
  seals: readonly SealRow[],
  problems: string[],
): Promise<SealReport['removals']> {
  const { rows: removals } = await tx.query<SealReport['removals'][number]>(
    `select kind, what, removed_by as by, db_user as "dbUser", unwind.exact_time(created_at) as at,
            entries::int as entries
     from unwind.removal order by id`,
  );
  const { rows } = await tx.query<{ entries: number }>(
    'select count(*)::int as entries from unwind.sealed_entry where salt is null',
  );
  const emptied = seals.filter((seal) => seal.emptied);
  const gone = emptied.reduce((sum, seal) => sum + Number(seal.entries), rows[0]?.entries ?? 0);
  const explained = removals.reduce((sum, { entries }) => sum + entries, 0);
  if (gone !== explained) {
    problems.push(
      `${gone} sealed entries were removed, but prune, forget and scrub only account for ${explained}.`,
    );
  }
  return removals;
}

const PART = 5_000;

/** Reads any number of rows without holding all of them in memory. */
async function* readInParts<T extends object>(
  tx: PoolClient,
  sql: string,
  values: unknown[] = [],
): AsyncGenerator<T[]> {
  await tx.query(`declare part no scroll cursor for ${sql}`, values);
  for (let last = false; !last;) {
    const { rows } = await tx.query<T>(`fetch ${PART} from part`);
    last = rows.length < PART;
    yield rows;
  }
  await tx.query('close part');
}

type Removal = SealReport['removals'][number];

/** Steps of one `prune` follow each other within minutes, and nobody needs a line for each. */
const SAME_RUN = 10 * 60_000;

function joinSteps(removals: readonly Removal[]): (Removal & { steps: number })[] {
  const runs: (Removal & { steps: number; until: string })[] = [];
  for (const removal of removals) {
    const last = runs.at(-1);
    const isNextStep =
      last?.kind === 'prune' &&
      (['kind', 'what', 'by', 'dbUser'] as const).every((key) => last[key] === removal[key]) &&
      Date.parse(removal.at) - Date.parse(last.until) < SAME_RUN;
    if (isNextStep) {
      last.entries += removal.entries;
      last.steps += 1;
      last.until = removal.at;
    } else {
      runs.push({ ...removal, steps: 1, until: removal.at });
    }
  }
  return runs;
}

const PROBLEMS_SHOWN = 20;
const REMOVALS_SHOWN = 10;

export function renderSealReport(report: SealReport, { timeZone }: RenderOptions = {}): string {
  const { seals, entries, at, checkedUpTo, waiting, removals, problems } = report;
  if (seals === 0 && problems.length === 0) {
    return 'The log has no seals yet. To make one, run: unwind seal\n';
  }
  const lines: string[] = [];
  if (problems.length > 0) {
    lines.push('The log was changed by something other than Unwind:', '');
    for (const problem of problems.slice(0, PROBLEMS_SHOWN)) {
      lines.push(`❌ ${problem}`);
    }
    if (problems.length > PROBLEMS_SHOWN) {
      lines.push(`   and ${problems.length - PROBLEMS_SHOWN} more`);
    }
    lines.push('');
  } else {
    lines.push(
      `✅ ${entries} entries under ${seals} ${seals === 1 ? 'seal' : 'seals'} are what they were when they were sealed`,
    );
  }
  const runs = joinSteps(removals);
  for (const { steps, ...removal } of runs.slice(-REMOVALS_SHOWN)) {
    const n = removal.entries;
    lines.push(
      `ℹ️  ${n} sealed ${n === 1 ? 'entry was' : 'entries were'} removed or changed by ${removal.kind} (${removal.what}), ${formatTime(removal.at, timeZone)}, by ${removal.by}, database user ${removal.dbUser}${steps > 1 ? `, in ${steps} steps` : ''}`,
    );
  }
  if (runs.length > REMOVALS_SHOWN) {
    lines.push(`ℹ️  and ${runs.length - REMOVALS_SHOWN} older removals`);
  }
  if (waiting > 0) {
    lines.push(
      `ℹ️  ${waiting} ${waiting === 1 ? 'entry has' : 'entries have'} no seal yet${at === null ? '' : `. The newest seal is from ${formatTime(at, timeZone)}`}`,
    );
  }
  if (checkedUpTo === null) {
    lines.push(
      '⚠️  Only the seals in this database were used. Someone with full rights could have replaced them too. Compare with lines that were kept elsewhere: unwind verify --against <file>',
    );
  } else if (problems.length === 0) {
    lines.push(`✅ Seal ${checkedUpTo} is the one that was kept outside the database`);
  }
  return toText(lines);
}
