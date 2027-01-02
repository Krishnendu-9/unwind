import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { ApplyResult } from '@unwind/core';
import type { Pool } from 'pg';
import type { Queue } from './queue.js';

type Labels = Readonly<Record<string, string | number>>;

/** The parts of a metric in the text format of Prometheus. */
function show(name: string, labels: Labels, value: number): string {
  const pairs = Object.entries(labels).map(([key, text]) => {
    const escaped = String(text)
      .replaceAll('\\', '\\\\')
      .replaceAll('\n', '\\n')
      .replaceAll('"', '\\"');
    return `${key}="${escaped}"`;
  });
  return `${name}${pairs.length > 0 ? `{${pairs.join(',')}}` : ''} ${value}`;
}

function describe(name: string, type: string, help: string): string[] {
  return [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`];
}

/** A number that only goes up, for each combination of labels. */
export class Counter<L extends Labels> {
  readonly #name: string;
  readonly #help: string;
  readonly #counts = new Map<string, { labels: L; value: number }>();

  /**
   * Starts at 0 for each of these. Prometheus only sees a number go up if it was there before, so
   * otherwise it would miss the first time.
   */
  constructor(name: string, help: string, from: readonly L[] = []) {
    this.#name = name;
    this.#help = help;
    for (const labels of from) {
      this.#counts.set(JSON.stringify(labels), { labels, value: 0 });
    }
  }

  add(labels: L): void {
    const key = JSON.stringify(labels);
    const entry = this.#counts.get(key) ?? { labels, value: 0 };
    entry.value += 1;
    this.#counts.set(key, entry);
  }

  read(): string[] {
    return [
      ...describe(this.#name, 'counter', this.#help),
      ...[...this.#counts.values()].map(({ labels, value }) => show(this.#name, labels, value)),
    ];
  }
}

/** How often something took how long, for each combination of labels. */
export class Histogram<L extends Labels> {
  readonly #name: string;
  readonly #help: string;
  readonly #limits: readonly number[];
  readonly #series = new Map<string, { labels: L; within: number[]; sum: number; all: number }>();

  /** `limits` are the upper ends of the buckets, from the smallest. */
  constructor(name: string, help: string, limits: readonly number[]) {
    this.#name = name;
    this.#help = help;
    this.#limits = limits;
  }

  add(labels: L, value: number): void {
    const key = JSON.stringify(labels);
    const entry = this.#series.get(key) ?? {
      labels,
      within: this.#limits.map(() => 0),
      sum: 0,
      all: 0,
    };
    // Each bucket also counts everything in the smaller ones.
    entry.within = entry.within.map((n, i) => (value <= (this.#limits[i] ?? 0) ? n + 1 : n));
    entry.sum += value;
    entry.all += 1;
    this.#series.set(key, entry);
  }

  read(): string[] {
    return [
      ...describe(this.#name, 'histogram', this.#help),
      ...[...this.#series.values()].flatMap(({ labels, within, sum, all }) => [
        ...within.map((n, i) =>
          show(`${this.#name}_bucket`, { ...labels, le: this.#limits[i] ?? 0 }, n),
        ),
        show(`${this.#name}_bucket`, { ...labels, le: '+Inf' }, all),
        show(`${this.#name}_sum`, labels, sum),
        show(`${this.#name}_count`, labels, all),
      ]),
    ];
  }
}

const REFUSAL_REASONS = ['wrong tokens', 'requests', 'queue', 'sign-ins'] as const;

/** Why a request was turned away before anything was done for it. */
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

const UNDO_RESULTS = [
  'applied',
  'unchanged',
  'stale',
  'already_undone',
  'needs_second_person',
  'failed',
] as const satisfies readonly ApplyResult['status'][];

const SIGN_IN_RESULTS = ['done', 'unknown', 'failed'] as const;

/** What the server counts about itself, for Prometheus. No names, addresses or paths of anyone. */
export class Metrics {
  static readonly contentType = 'text/plain; version=0.0.4; charset=utf-8';

  readonly requests = new Histogram<{ method: string; route: string; status: number }>(
    'unwind_http_request_duration_seconds',
    'How long requests took, by route and status',
    [0.01, 0.05, 0.1, 0.5, 1, 5, 10, 30, 60],
  );
  readonly undos = new Counter<{ result: ApplyResult['status'] }>(
    'unwind_undos_total',
    'Undos that were asked for, by what came of them',
    UNDO_RESULTS.map((result) => ({ result })),
  );
  readonly wrongTokens = new Counter<Record<string, never>>(
    'unwind_wrong_tokens_total',
    'Access tokens that belong to nobody',
    [{}],
  );
  readonly signIns = new Counter<{ result: (typeof SIGN_IN_RESULTS)[number] }>(
    'unwind_company_sign_ins_total',
    'People who came back from the company, by whether they have an account here',
    SIGN_IN_RESULTS.map((result) => ({ result })),
  );
  readonly refused = new Counter<{ reason: RefusalReason }>(
    'unwind_refused_requests_total',
    'Requests that were turned away because there were too many',
    REFUSAL_REASONS.map((reason) => ({ reason })),
  );
  readonly #pool: Pool;
  readonly #queues: Readonly<Record<string, Queue>>;
  readonly #delay = monitorEventLoopDelay({ resolution: 20 });

  constructor(pool: Pool, queues: Readonly<Record<string, Queue>>) {
    this.#pool = pool;
    this.#queues = queues;
    this.#delay.enable();
  }

  read(): string {
    const gauges = (
      name: string,
      help: string,
      label: string,
      values: Readonly<Record<string, number>>,
    ): string[] => [
      ...describe(name, 'gauge', help),
      ...Object.entries(values).map(([key, value]) => show(name, { [label]: key }, value)),
    ];
    const gauge = (name: string, help: string, value: number): string[] => [
      ...describe(name, 'gauge', help),
      show(name, {}, value),
    ];
    const ofQueues = (read: (queue: Queue) => number): Record<string, number> =>
      Object.fromEntries(Object.entries(this.#queues).map(([name, queue]) => [name, read(queue)]));
    const { totalCount, idleCount, waitingCount, options } = this.#pool;
    // Everything else waits while a large plan is worked out. This shows for how long.
    const delay = this.#delay.percentile(99) / 1e9;
    this.#delay.reset();
    return [
      ...this.requests.read(),
      ...this.undos.read(),
      ...this.wrongTokens.read(),
      ...this.signIns.read(),
      ...this.refused.read(),
      ...gauges(
        'unwind_queue_running',
        'Requests that are being worked on. Undos are in the queue of the previews',
        'queue',
        ofQueues(({ running }) => running),
      ),
      ...gauges(
        'unwind_queue_waiting',
        'Requests that wait for their turn',
        'queue',
        ofQueues(({ waiting }) => waiting),
      ),
      ...gauges('unwind_database_connections', 'Open connections to the database', 'state', {
        busy: totalCount - idleCount,
        idle: idleCount,
      }),
      ...gauge(
        'unwind_database_connections_max',
        'Connections that the server may open',
        options.max,
      ),
      ...gauge(
        'unwind_database_waiting',
        'How many wait for a connection, which should be 0 almost always',
        waitingCount,
      ),
      ...gauge(
        'nodejs_eventloop_lag_p99_seconds',
        'How late the process was, in the slowest 1% of the time since this was last read',
        delay,
      ),
      ...gauge(
        'process_resident_memory_bytes',
        'Memory that the process uses',
        process.memoryUsage.rss(),
      ),
      ...gauge(
        'process_start_time_seconds',
        'When the process started, in seconds since 1970',
        Math.round(Date.now() / 1000 - process.uptime()),
      ),
      '',
    ].join('\n');
  }

  stop(): void {
    this.#delay.disable();
  }
}
