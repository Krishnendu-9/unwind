import {
  addRule,
  apply,
  approveRule,
  describeAction,
  describePlan,
  describeResult,
  findUndoRequest,
  getAction,
  listActions,
  listRules,
  plan,
  planApproved,
  rejectRule,
  requestUndo,
  type Access,
  type ActionSummary,
  type Answers,
  type NewRule,
  type Plan,
  type PreviewView,
  type ReadLimits,
  type TimeLimits,
} from '@unwind/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type {
  ActionLine,
  ActionList,
  ApplyRequest,
  ApplyResponse,
  Me,
  PreviewResponse,
  RuleList,
} from './api.js';
import { accountOf, needs } from './guard.js';
import { TooSlowError } from './errors.js';
import type { Metrics } from './metrics.js';
import { CallerLeftError, type Queue } from './queue.js';

/** Rows listed under one line of a preview. The line says how many there are. */
const MAX_ROWS = 200;
const PAGE = 50;

/** An approval names every row that was asked about, so it can be large. */
const MAX_APPROVAL = 32 * 1024 * 1024;

// Numbers in an address arrive as text.
const id = { type: 'string', pattern: '^[1-9]\\d{0,8}$' };
const oneId = object({ id }, ['id']);
const name = { type: 'string', minLength: 1, maxLength: 200 };
const names = { type: 'array', items: name, minItems: 1 };

function object(properties: object, required: readonly string[] = []): object {
  return { type: 'object', properties, required, additionalProperties: false };
}

const listQuery = object({
  before: id,
  limit: { type: 'string', pattern: '^([1-9]\\d?|1\\d\\d|200)$' },
  actor: name,
});

const applyBody = object(
  {
    fingerprint: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    items: { type: 'array', items: { type: 'string' } },
    answers: { type: 'object', additionalProperties: { enum: ['keep', 'restore'] } },
  },
  ['fingerprint', 'items'],
);

const column = { table: name, column: name };
const newRule = {
  // Fastify only accepts a body that fits one of these.
  oneOf: [
    object(
      {
        kind: { const: 'counter' },
        ...column,
        minValue: {
          anyOf: [{ type: 'number' }, { type: 'string', pattern: '^-?\\d+(\\.\\d+)?$' }],
        },
      },
      ['kind', 'table', 'column'],
    ),
    object({ kind: { enum: ['ignore', 'external'] }, ...column }, ['kind', 'table', 'column']),
    object(
      {
        kind: { const: 'copy' },
        ...column,
        sourceTable: name,
        sourceColumn: name,
        join: { type: 'object', additionalProperties: name, minProperties: 1 },
        via: names,
      },
      ['kind', 'table', 'column', 'sourceTable', 'sourceColumn'],
    ),
  ],
};

const mayUndo = needs('operator', 'Undoing');
const mayManageRules = needs('admin', 'Managing rules');

export interface RouteOptions {
  maxRows: number;
  previewSeconds: number;
  secondPersonOver: number;
  /** For everything that reads all rows of an action. */
  queue: Queue;
  /** For lists of actions. */
  lists: Queue;
  metrics: Metrics;
}

/** Every address of the API. The guard has already found out who is asking. */
export function addRoutes(
  api: FastifyInstance,
  pool: Pool,
  { maxRows, previewSeconds, secondPersonOver, queue, lists, metrics }: RouteOptions,
): void {
  // The database's own limit, in case it can't be told to stop. A little longer, because the server
  // has a better explanation.
  const statementTimeoutMs = (previewSeconds + 1) * 1000;
  const inTurn = <T>(
    turns: Queue,
    request: FastifyRequest,
    reply: FastifyReply,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const left = new AbortController();
    // Also comes after the answer was sent, when it makes no difference any more.
    reply.raw.once('close', () => {
      left.abort(new CallerLeftError());
    });
    return turns.run(accountOf(request).name, left.signal, () => work(left.signal));
  };
  /** For what only reads. It is stopped if it takes too long, or if nobody waits for it any more. */
  const readInTurn = <T>(
    turns: Queue,
    request: FastifyRequest,
    reply: FastifyReply,
    read: (limits: ReadLimits) => Promise<T>,
  ): Promise<T> =>
    inTurn(turns, request, reply, async (left) => {
      // Starts now, because waiting for a turn doesn't keep anybody else waiting.
      const tooSlow = new AbortController();
      const timer = setTimeout(() => {
        tooSlow.abort(new TooSlowError(previewSeconds));
      }, previewSeconds * 1000);
      try {
        const signal = AbortSignal.any([left, tooSlow.signal]);
        return await read({ maxRows, statementTimeoutMs, signal, ...accessOf(request) });
      } finally {
        clearTimeout(timer);
      }
    });

  api.get('/me', async (request): Promise<Me> => {
    const { name: own, role, expiresAt, tables } = accountOf(request);
    return Promise.resolve({ name: own, role, expiresAt, tables });
  });

  api.get<{ Querystring: { before?: string; limit?: string; actor?: string } }>(
    '/actions',
    { schema: { querystring: listQuery } },
    async (request, reply): Promise<ActionList> => {
      const { query } = request;
      const limit = Number(query.limit ?? PAGE);
      const filter = {
        // One more, to know whether there are others.
        limit: limit + 1,
        ...(query.before === undefined ? {} : { before: Number(query.before) }),
        ...(query.actor === undefined ? {} : { actor: query.actor }),
      };
      const found = await readInTurn(lists, request, reply, (limits) =>
        listActions(pool, filter, limits),
      );
      return { actions: found.slice(0, limit).map(toLine), more: found.length > limit };
    },
  );

  api.get<{ Params: { id: string } }>(
    '/actions/:id',
    { schema: { params: oneId } },
    async (request, reply) =>
      readInTurn(queue, request, reply, (limits) =>
        getAction(pool, Number(request.params.id), limits),
      ),
  );

  api.post<{ Params: { id: string } }>(
    '/actions/:id/plan',
    { schema: { params: oneId } },
    async (request, reply) =>
      readInTurn(queue, request, reply, (limits) =>
        preview(pool, Number(request.params.id), accountOf(request).name, limits),
      ),
  );

  api.post<{ Params: { id: string }; Body: ApplyRequest }>(
    '/actions/:id/apply',
    { onRequest: mayUndo, bodyLimit: MAX_APPROVAL, schema: { params: oneId, body: applyBody } },
    async (request, reply): Promise<ApplyResponse> =>
      // Isn't stopped if the caller leaves, because then nobody would know what became of it.
      inTurn(queue, request, reply, async () => {
        const { fingerprint, items, answers = {} } = request.body;
        const actionId = Number(request.params.id);
        const { name: actor } = accountOf(request);
        const access = accessOf(request);
        const approved = { fingerprint, items: items.map((item) => ({ id: item })) };
        const asked = await findUndoRequest(pool, actionId);
        const confirms =
          asked !== undefined &&
          asked.requestedBy !== actor &&
          asked.approved.fingerprint === fingerprint &&
          sameAnswers(asked.answers, answers, items);
        // What is carried out is what the first person approved. The second one saw the same.
        const result = await apply(pool, actionId, confirms ? asked.approved : approved, {
          answers,
          actor,
          maxRows,
          maxRowsWritten: secondPersonOver,
          ...access,
          ...(confirms && { confirms: asked }),
        });
        if (result.status === 'needs_second_person') {
          await requestUndo(pool, actionId, approved, { answers, by: actor });
          metrics.undos.add({ result: result.status });
          void reply.code(202);
          return { result: describeResult(result) };
        }
        metrics.undos.add({ result: result.status });
        if (result.status !== 'applied' && result.status !== 'unchanged') {
          void reply.code(409);
        }
        const view = describeResult(result);
        return {
          result:
            result.status === 'applied' && result.askedBy !== null
              ? {
                  ...view,
                  info: [...view.info, `Asked for by ${result.askedBy}, and confirmed by ${actor}`],
                }
              : view,
          ...(result.status === 'stale'
            ? { preview: { ...(await describe(pool, result.plan, access)), request: null } }
            : {}),
        };
      }),
  );

  api.get('/rules', async (request): Promise<RuleList> => {
    const { tables } = accountOf(request);
    const rules = await listRules(pool);
    return {
      rules: rules.filter(({ table, sourceTable }) =>
        [table, sourceTable ?? table].every((one) => tables?.includes(one) ?? true),
      ),
    };
  });

  api.post<{ Body: NewRule }>(
    '/rules',
    { onRequest: mayManageRules, schema: { body: newRule } },
    async (request, reply) => {
      const id = await addRule(pool, { ...request.body, createdBy: accountOf(request).name });
      void reply.code(201);
      return { id };
    },
  );

  // Nothing has to be sent. If something is, it must not look as if it had an effect.
  const nothing = { ...object({}), type: ['object', 'null'] };
  api.post<{ Params: { id: string } }>(
    '/rules/:id/approve',
    { onRequest: mayManageRules, schema: { params: oneId, body: nothing } },
    async (request) => {
      const ruleId = Number(request.params.id);
      await approveRule(pool, ruleId, { by: accountOf(request).name });
      return { id: ruleId, status: 'approved' };
    },
  );

  api.post<{ Params: { id: string } }>(
    '/rules/:id/reject',
    { onRequest: mayManageRules, schema: { params: oneId, body: nothing } },
    async ({ params }) => {
      await rejectRule(pool, Number(params.id));
      return { id: Number(params.id), status: 'rejected' };
    },
  );
}

/** What everything that reads the log for this request has to leave out. */
function accessOf(request: FastifyRequest): Access {
  const { tables } = accountOf(request);
  return tables === null ? {} : { tables };
}

function toLine(action: ActionSummary): ActionLine {
  const { id: actionId, label, actor, dbUser, at, source } = action;
  return { id: actionId, label, actor, dbUser, at, source, ...describeAction(action) };
}

/** The preview of what somebody else asked for, if that still counts, or else a new one. */
async function preview(
  pool: Pool,
  actionId: number,
  account: string,
  limits: ReadLimits,
): Promise<PreviewResponse> {
  const asked = await findUndoRequest(pool, actionId);
  if (!asked) {
    const undo = await plan(pool, actionId, limits);
    return { ...(await describe(pool, undo, limits)), request: null };
  }
  const { approved, plan: undo } = await planApproved(pool, actionId, asked.approved, limits);
  const { requestedBy: by, at, answers } = asked;
  return {
    ...(await describe(pool, undo, limits)),
    request: approved ? { by, at, own: by === account, answers } : null,
  };
}

/**
 * Whether two people decided the same. Leaving something alone is the same as not answering, except
 * for a single row: its answer wins over the one for its question. If in doubt, they differ, and
 * then the second one only makes a new request.
 */
function sameAnswers(a: Answers, b: Answers, items: readonly string[]): boolean {
  const rows = new Set(items);
  const decisions = (answers: Answers): string => {
    const given = Object.entries(answers);
    const wholeQuestion = given.some(([id, answer]) => answer === 'restore' && !rows.has(id));
    return JSON.stringify(
      given
        .filter(([id, answer]) => answer === 'restore' || (wholeQuestion && rows.has(id)))
        .sort(([one], [other]) => (one < other ? -1 : 1)),
    );
  };
  return decisions(a) === decisions(b);
}

function describe(pool: Pool, undo: Plan, limits: TimeLimits & Access): Promise<PreviewView> {
  return describePlan(pool, undo, { ...limits, maxRows: MAX_ROWS });
}
