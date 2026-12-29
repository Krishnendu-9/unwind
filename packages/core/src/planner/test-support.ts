import { neededProbes } from './plan.js';
import {
  probeKey,
  rowKey,
  type ActionInfo,
  type ColumnFacts,
  type ForeignKey,
  type History,
  type LaterChange,
  type LoggedChange,
  type Rule,
  type Snapshot,
  type TableFacts,
} from './snapshot.js';
import type { Cells, JsonText } from './values.js';

/** Writes `{ id: 1 }` the way PostgreSQL prints jsonb. */
export function pk(id: number): JsonText {
  return `{"id": ${id}}`;
}

export function columns(...names: string[]): ColumnFacts[] {
  return names.map((name) => ({
    name,
    generated: name === 'search_text',
    fixed: false,
    required: false,
    redacted: false,
  }));
}

function table(name: string, names: string[], facts: Partial<TableFacts> = {}): TableFacts {
  return {
    name: `public.${name}`,
    schemaVersion: 1,
    drift: null,
    hidesRows: false,
    foreignCode: [],
    pk: ['id'],
    columns: columns('id', ...names),
    uniques: [],
    uncheckedIndexes: [],
    uncheckedKeys: [],
    foreignKeys: [],
    triggers: [],
    ...facts,
  };
}

export function foreignKey(
  column: string,
  parent: string,
  more: Partial<ForeignKey> = {},
): ForeignKey {
  return {
    columns: [column],
    parent: `public.${parent}`,
    parentColumns: ['id'],
    onDelete: 'nothing',
    exact: true,
    deferrable: false,
    ...more,
  };
}

export const TABLES = {
  products: table('products', [
    'name',
    'description',
    'price',
    'stock',
    'updated_at',
    'search_text',
  ]),
  customers: table('customers', ['email', 'welcome_sent_at'], {
    uniques: [{ columns: ['email'], nullsEqual: false }],
  }),
  orders: table('orders', ['customer_id', 'product_id', 'unit_price'], {
    foreignKeys: [
      foreignKey('customer_id', 'customers', { onDelete: 'delete' }),
      foreignKey('product_id', 'products'),
    ],
  }),
};

let nextRule = 1;
export function rule(kind: Rule['kind'], cell: string, more: Partial<Rule> = {}): Rule {
  const [name = '', column = ''] = cell.split('.');
  return {
    id: nextRule++,
    kind,
    table: `public.${name}`,
    column,
    sourceTable: null,
    sourceColumn: null,
    join: null,
    minValue: null,
    ...more,
  };
}

export const RULES: Rule[] = [
  rule('counter', 'products.stock'),
  rule('ignore', 'products.updated_at'),
  rule('external', 'customers.welcome_sent_at'),
  rule('copy', 'orders.unit_price', {
    sourceTable: 'public.products',
    sourceColumn: 'price',
    join: { product_id: 'id' },
  }),
];

export function action(id: number, actor: string | null, hour = 10): ActionInfo {
  return {
    id,
    label: `Action ${id}`,
    actor,
    source: actor === null ? 'unknown' : 'app',
    at: `2026-12-28T${String(hour).padStart(2, '0')}:00:00Z`,
  };
}

/** One change by the action being undone. `before` null means insert, `after` null means delete. */
export function change(
  id: number,
  name: string,
  before: Cells | null,
  after: Cells | null,
): LoggedChange {
  const oldPk = before && `{"id": ${before['id'] ?? ''}}`;
  const newPk = after && `{"id": ${after['id'] ?? ''}}`;
  return {
    id,
    table: `public.${name}`,
    op: before ? (after ? 'U' : 'D') : 'I',
    pk: oldPk ?? newPk ?? '',
    newPk: oldPk && newPk && oldPk !== newPk ? newPk : null,
    before,
    after,
    unrecorded: [],
    unrecordedChanges: [],
    schemaVersion: 1,
  };
}

export function later(
  id: number,
  actionId: number,
  cell: string,
  rowId: number,
  more: Partial<LaterChange> = {},
): LaterChange {
  const [name = '', column] = cell.split('.');
  return {
    id,
    actionId,
    table: `public.${name}`,
    op: 'U',
    pk: pk(rowId),
    newPk: null,
    touched: column ? [column] : [],
    ...more,
  };
}

export interface SnapshotInput extends Partial<Omit<History, 'tables' | 'currentRows'>> {
  /** Current rows by table name. */
  rows?: Record<string, Cells[]>;
  tables?: Record<string, TableFacts>;
  /** Primary keys found for a probe, by `table(columns)`. Any probe not listed found nothing. */
  found?: Record<string, JsonText[]>;
}

/** Builds a snapshot from the parts a test cares about. */
export function snapshot(input: SnapshotInput): Snapshot {
  const tables = Object.values({ ...TABLES, ...input.tables });
  const rows = Object.entries(input.rows ?? {}).flatMap(([name, list]) =>
    list.map((cells) => [rowKey(`public.${name}`, `{"id": ${cells['id'] ?? ''}}`), cells] as const),
  );
  const history: History = {
    action: action(1, 'rahul'),
    changes: [],
    laterChanges: [],
    laterActions: { 2: action(2, 'priya', 11), 3: action(3, 'ben', 12), 4: action(4, null, 13) },
    copies: [],
    rules: RULES,
    events: [],
    erasures: [],
    refusals: [],
    refusalsMissing: false,
    undone: { chain: [], plannedItems: [] },
    ...input,
    tables: Object.fromEntries(tables.map((facts) => [facts.name, facts])),
    currentRows: Object.fromEntries(rows),
  };
  const matches = neededProbes(history).map((probe) => {
    const name = `${probe.table.replace('public.', '')}(${Object.keys(probe.values).join(', ')})`;
    return [probeKey(probe), input.found?.[name] ?? []] as const;
  });
  return { ...history, matches: Object.fromEntries(matches) };
}
