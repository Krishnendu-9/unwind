-- One row per transaction that changed a tracked table.
create table unwind.action (
  id bigint generated always as identity primary key,
  txid xid8 not null,
  -- now() is fixed for a whole transaction. Together with txid it stays unique even if this
  -- database is copied to another server, where transaction ids can repeat.
  xact_start timestamptz not null default now(),
  label text,
  actor text,
  source text not null default 'unknown' check (source in ('app', 'unwind', 'unknown')),
  undoes_action_id bigint references unwind.action (id),
  created_at timestamptz not null default clock_timestamp(),
  unique (txid, xact_start)
);

-- One row per changed row. For a single row, id order is the order the changes really happened.
create table unwind.change (
  id bigint generated always as identity primary key,
  action_id bigint not null references unwind.action (id),
  table_name text not null,
  op char(1) not null check (op in ('I', 'U', 'D')),
  pk jsonb not null,
  -- Only set when an UPDATE changed the primary key itself.
  new_pk jsonb,
  old_row jsonb,
  new_row jsonb,
  changed_cols text[],
  schema_version int not null,
  created_at timestamptz not null default clock_timestamp()
);
create index on unwind.change (table_name, pk);
create index on unwind.change (table_name, new_pk) where new_pk is not null;
create index on unwind.change (action_id);

-- Columns that an action's UPDATE statements named in SET, even if the value stayed the same.
create table unwind.targeted_column (
  action_id bigint not null references unwind.action (id),
  table_name text not null,
  column_name text not null,
  primary key (action_id, table_name, column_name)
);

-- Versions come from one sequence for all tables. A table that is untracked, dropped or renamed
-- and then tracked again can never reuse a number that older log rows already carry.
create sequence unwind.schema_version_seq as int;

create table unwind.tracked_table (
  table_name text primary key,
  table_oid oid not null unique,
  pk_cols text[] not null,
  layout jsonb not null,
  schema_version int not null default nextval('unwind.schema_version_seq'),
  allow_truncate boolean not null default false,
  migration_started_at timestamptz,
  tracked_at timestamptz not null default now()
);

-- Facts about the data that the database doesn't hold, approved by a person.
create table unwind.rule (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('counter', 'copy', 'ignore', 'external')),
  table_name text not null,
  column_name text not null,
  source_table text,
  source_column text,
  join_map jsonb,
  min_value numeric,
  status text not null default 'approved' check (status in ('suggested', 'approved', 'rejected')),
  origin text not null default 'human' check (origin in ('human', 'ai')),
  note text,
  created_by text,
  approved_by text,
  approved_at timestamptz
);

create table unwind.undo_run (
  id bigint generated always as identity primary key,
  target_action_id bigint not null references unwind.action (id),
  undo_action_id bigint references unwind.action (id),
  plan jsonb not null,
  answers jsonb,
  status text not null check (status in ('previewed', 'applied', 'stale', 'failed')),
  requested_by text,
  created_at timestamptz not null default now()
);
create unique index undo_run_applied_once on unwind.undo_run (target_action_id)
  where status = 'applied';

-- Things the row triggers cannot see.
create table unwind.uncovered_event (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('truncate', 'ddl', 'untracked_write')),
  table_name text,
  detail text,
  txid xid8,
  created_at timestamptz not null default now()
);

create table unwind.refused_attempt (
  id bigint generated always as identity primary key,
  label text,
  actor text,
  reason text,
  refs jsonb,
  created_at timestamptz not null default now()
);
