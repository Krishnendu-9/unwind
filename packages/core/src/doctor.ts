import type { Pool, PoolClient } from 'pg';
import { detectionMethod, findPendingMigrations } from './install.js';
import { formatTime, toText, type RenderOptions } from './planner/render.js';
import { findSchemaDrift } from './tracking.js';
import { inTransaction } from './transaction.js';
import { listAppCode } from './trust.js';

export interface Finding {
  /** `problem` means that Unwind misses changes or can't work. The others are for a person to judge. */
  level: 'problem' | 'warning' | 'info';
  message: string;
  /** What to do about it. */
  advice?: string;
}

export interface DoctorReport {
  /** True if there are no problems. There may be warnings. */
  healthy: boolean;
  findings: Finding[];
  /** Null if Unwind isn't installed completely. */
  log: { actions: number; changes: number; bytes: number; oldest: string | null } | null;
}

/** Checks whether Unwind is set up properly and sees every change. Changes nothing. */
export async function doctor(pool: Pool): Promise<DoctorReport> {
  return inTransaction(
    pool,
    async (tx) => {
      const missing = await findPendingMigrations(tx);
      if (missing !== 'none') {
        const message =
          missing === 'all'
            ? 'Unwind is not installed in this database.'
            : 'Unwind was updated, but this database was not.';
        return {
          healthy: false,
          findings: [{ level: 'problem', message, advice: 'Run: unwind init' }],
          log: null,
        };
      }
      const log = await measureLog(tx);
      const findings = [
        ...(await checkTracked(tx)),
        ...(await checkRowSecurity(tx)),
        ...(await checkCode(tx)),
        ...(await checkUntracked(tx)),
        ...(await checkRules(tx)),
        ...(await checkEvents(tx)),
        await describeDetection(tx),
      ];
      return { healthy: findings.every(({ level }) => level !== 'problem'), findings, log };
    },
    'isolation level repeatable read read only',
  );
}

async function checkTracked(tx: PoolClient): Promise<Finding[]> {
  const drift = (await findSchemaDrift(tx)).map(({ table, problem }): Finding => ({
    level: 'problem',
    message: `${table}: ${problem}, and Unwind was not told.`,
    advice: problem.startsWith('a migration')
      ? `If no migration is running, run this SQL: select unwind.end_migration('${table}')`
      : problem === 'it was dropped'
        ? `Run: unwind untrack ${table}`
        : 'Run unwind track for this table again',
  }));
  const { rows } = await tx.query<{ table: string; captured: boolean }>(
    `select unwind.qualified_name(t.table_oid) as "table",
            bool_and(e.name <> '00_unwind_capture') as captured
     from unwind.tracked_table t
     join pg_class c on c.oid = t.table_oid
     cross join lateral (
       values ('00_unwind_capture'), ('00_unwind_truncate')
       union all
       select format('00_unwind_target_%s', attnum) from pg_attribute
       where attrelid = c.oid and attnum > 0 and not attisdropped and attgenerated = ''
     ) e (name)
     where t.migration_started_at is null and not exists (
       select from pg_trigger g
       where g.tgrelid = c.oid and g.tgname = e.name and g.tgenabled in ('O', 'A'))
     group by 1 order by 1`,
  );
  const triggers = rows.map(({ table, captured }): Finding => ({
    level: 'problem',
    message: captured
      ? `${table}: some triggers are missing or disabled, so its changes are only partly recorded.`
      : `${table}: triggers are missing or disabled, so its changes are not being recorded.`,
    advice: `Run: unwind track ${table}`,
  }));
  return [...drift, ...triggers];
}

async function checkRowSecurity(tx: PoolClient): Promise<Finding[]> {
  const { rows } = await tx.query<{ table: string; user: string }>(
    `select t.table_name as "table", quote_ident(current_user) as "user"
     from unwind.tracked_table t join pg_class c on c.oid = t.table_oid
     where not unwind.sees_all_rows(c.oid) order by 1`,
  );
  return rows.map(({ table, user }) => ({
    level: 'problem',
    message: `${table}: row-level security can hide rows from ${user}, so this user can't undo anything there.`,
    advice: `Run this SQL: create policy unwind_sees_all on ${table} to ${user} using (true). Or give the user BYPASSRLS`,
  }));
}

async function checkCode(tx: PoolClient): Promise<Finding[]> {
  return (await listAppCode(tx))
    .filter(({ trusted }) => !trusted)
    .map(({ name, owner }) => ({
      level: 'problem',
      message: `${name} belongs to ${owner} and would run with the rights of whoever undoes. Nobody has approved it, so undos that need it are refused.`,
      advice: 'Look at it with: unwind trust',
    }));
}

async function checkUntracked(tx: PoolClient): Promise<Finding[]> {
  const { rows } = await tx.query<{ why: 'open' | 'no key' | 'parts'; tables: string }>(
    `select why, string_agg(name, ', ' order by name) as tables
     from (
       select unwind.qualified_name(c.oid) as name, case
         when c.relkind = 'p'
           or exists (select from pg_inherits where c.oid in (inhrelid, inhparent)) then 'parts'
         when unwind.primary_key(c.oid) is null then 'no key'
         else 'open' end as why
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where c.relkind in ('r', 'p') and c.relpersistence <> 't'
         and n.nspname not in ('unwind', 'information_schema') and n.nspname !~ '^pg_'
         and not exists (select from unwind.tracked_table where table_oid = c.oid)
         -- Tables that an extension brought along.
         and not exists (
           select from pg_depend
           where classid = 'pg_class'::regclass and objid = c.oid and deptype = 'e')
     ) t
     group by why`,
  );
  const tablesFor = new Map(rows.map(({ why, tables }) => [why, tables]));
  const findings: Finding[] = [];
  const add = (why: 'open' | 'no key' | 'parts', message: string, advice?: string): void => {
    const tables = tablesFor.get(why);
    if (tables !== undefined) {
      findings.push({
        level: 'warning',
        message: `${message}: ${tables}`,
        ...(advice === undefined ? {} : { advice }),
      });
    }
  };
  add('open', 'Changes to these tables are not recorded', 'Run unwind track for those that matter');
  add('no key', 'These tables have no primary key, so they can’t be tracked');
  add('parts', 'These tables use partitions or inheritance, so they can’t be tracked');
  return findings;
}

async function checkRules(tx: PoolClient): Promise<Finding[]> {
  const { rows } = await tx.query<{ id: number; rule: string }>(
    `select r.id::int as id, format('%s %s.%I', r.kind, r.table_name, r.column_name) as rule
     from unwind.rule r
     where r.status = 'approved' and exists (
       select from (values (r.table_name, r.column_name), (r.source_table, r.source_column))
         used (table_name, column_name)
       where used.table_name is not null and not exists (
         select from unwind.tracked_table t
         join pg_attribute a on a.attrelid = t.table_oid and a.attname = used.column_name
           and a.attnum > 0 and not a.attisdropped
         where t.table_name = used.table_name))
     order by r.id`,
  );
  return rows.map(({ id, rule }) => ({
    level: 'warning',
    message: `Rule ${id} (${rule}) names a column that no longer exists or isn't tracked, so it does nothing.`,
    advice: `Track the table, or run: unwind rules reject ${id}`,
  }));
}

async function checkEvents(tx: PoolClient): Promise<Finding[]> {
  const { rows } = await tx.query<{ kind: string; table: string; times: number; last: string }>(
    `select kind, coalesce(table_name, 'an unknown table') as "table", count(*)::int as times,
            to_char(max(created_at) at time zone 'UTC', 'YYYY-MM-DD') as last
     from unwind.uncovered_event group by 1, 2 order by 1 desc, 2`,
  );
  return rows.map(({ kind, table, times, last }) => {
    const often = times === 1 ? `on ${last}` : `${times} times, last on ${last}`;
    if (kind === 'ddl') {
      return {
        level: 'info',
        message: `${table} was altered or dropped ${often}. Undoing something from before that may bring up more questions.`,
      };
    }
    return {
      level: 'warning',
      message:
        kind === 'truncate'
          ? `${table} was emptied with TRUNCATE ${often}. Those rows can't be put back.`
          : `${table} was changed without a record ${often}.`,
    };
  });
}

async function describeDetection(tx: PoolClient): Promise<Finding> {
  return {
    level: 'info',
    message:
      (await detectionMethod(tx)) === 'event-trigger'
        ? 'Changes to the structure of tables are noticed straight away.'
        : 'This server has no event trigger for Unwind, so changes to the structure of tables are only noticed when they matter. After changing a table, run unwind track again.',
  };
}

async function measureLog(tx: PoolClient): Promise<NonNullable<DoctorReport['log']>> {
  const { rows } = await tx.query<{
    actions: string;
    changes: string;
    bytes: string;
    oldest: string | null;
  }>(
    `select (select count(*) from unwind.action) as actions,
            (select count(*) from unwind.change) as changes,
            (select sum(pg_total_relation_size(c.oid)) from pg_class c
             where c.relkind = 'r' and c.relnamespace = 'unwind'::regnamespace) as bytes,
            (select to_char(min(created_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
             from unwind.action) as oldest`,
  );
  const [row] = rows;
  return {
    actions: Number(row?.actions),
    changes: Number(row?.changes),
    bytes: Number(row?.bytes),
    oldest: row?.oldest ?? null,
  };
}

const SYMBOLS = { problem: '❌', warning: '⚠️ ', info: 'ℹ️ ' } as const;

/** Writes the report as text, the most serious findings first. */
export function renderDoctor(
  { findings, log }: DoctorReport,
  { timeZone }: Pick<RenderOptions, 'timeZone'> = {},
): string {
  const lines: string[] = [];
  for (const level of ['problem', 'warning', 'info'] as const) {
    for (const { message, advice } of findings.filter((finding) => finding.level === level)) {
      lines.push(`${SYMBOLS[level]} ${message}`);
      if (advice !== undefined) {
        lines.push(`     ${advice}`);
      }
    }
  }
  if (log) {
    const since =
      log.oldest === null ? '' : ` The oldest is from ${formatTime(log.oldest, timeZone)}.`;
    lines.push(
      `${SYMBOLS.info} The log holds ${log.actions} ${log.actions === 1 ? 'action' : 'actions'} with ${log.changes} changed ${log.changes === 1 ? 'row' : 'rows'}, and takes ${showBytes(log.bytes)}.${since}`,
    );
  }
  const problems = findings.filter(({ level }) => level === 'problem').length;
  lines.push(
    '',
    problems === 0
      ? 'No problems found.'
      : `${problems} ${problems === 1 ? 'problem' : 'problems'} found.`,
  );
  return toText(lines);
}

function showBytes(bytes: number): string {
  const units = ['bytes', 'kB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 || value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit] ?? ''}`;
}
