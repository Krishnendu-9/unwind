import {
  addRule,
  apply,
  approveRule,
  describeAction,
  describePlan,
  describeResult,
  getAction,
  listActions,
  listRules,
  plan,
  rejectRule,
  type ActionSummary,
  type NewRule,
  type Plan,
  type PreviewView,
  type ReadLimits,
} from '@unwind/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { ActionLine, ActionList, ApplyRequest, ApplyResponse, Me, RuleList } from './api.js';
import { accountOf, needs } from './guard.js';
import { Queue } from './queue.js';

/** Rows listed under one line of a preview. The line says how many there are. */
const MAX_ROWS = 200;
const PAGE = 50;

/** An approval names every row that was asked about, so it can be large. */
const MAX_APPROVAL = 32 * 1024 * 1024;

/** Previews and undos at the same time. More wouldn't be faster, but would need more memory. */
const AT_ONCE = 2;
const MAX_WAITING = 20;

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

/** Every address of the API. The guard has already found out who is asking. */
export function addRoutes(api: FastifyInstance, pool: Pool, limits: ReadLimits): void {
  const queue = new Queue(AT_ONCE, MAX_WAITING);
  /** For everything that reads all rows of an action. The rest never waits for it. */
  const inTurn = <T>(
    request: FastifyRequest,
    reply: FastifyReply,
    work: () => Promise<T>,
  ): Promise<T> => {
    const left = new AbortController();
    // Also comes after the answer was sent, when it makes no difference any more.
    reply.raw.once('close', () => {
      left.abort();
    });
    return queue.run(accountOf(request).name, left.signal, work);
  };

  api.get('/me', async (request): Promise<Me> => Promise.resolve(accountOf(request)));

  api.get<{ Querystring: { before?: string; limit?: string; actor?: string } }>(
    '/actions',
    { schema: { querystring: listQuery } },
    async ({ query }): Promise<ActionList> => {
      const limit = Number(query.limit ?? PAGE);
      const found = await listActions(pool, {
        // One more, to know whether there are others.
        limit: limit + 1,
        ...(query.before === undefined ? {} : { before: Number(query.before) }),
        ...(query.actor === undefined ? {} : { actor: query.actor }),
      });
      return { actions: found.slice(0, limit).map(toLine), more: found.length > limit };
    },
  );

  api.get<{ Params: { id: string } }>(
    '/actions/:id',
    { schema: { params: oneId } },
    async (request, reply) =>
      inTurn(request, reply, () => getAction(pool, Number(request.params.id), limits)),
  );

  api.post<{ Params: { id: string } }>(
    '/actions/:id/plan',
    { schema: { params: oneId } },
    async (request, reply) =>
      inTurn(request, reply, async () =>
        describe(pool, await plan(pool, Number(request.params.id), limits)),
      ),
  );

  api.post<{ Params: { id: string }; Body: ApplyRequest }>(
    '/actions/:id/apply',
    { onRequest: mayUndo, bodyLimit: MAX_APPROVAL, schema: { params: oneId, body: applyBody } },
    async (request, reply): Promise<ApplyResponse> =>
      inTurn(request, reply, async () => {
        const { fingerprint, items, answers = {} } = request.body;
        const result = await apply(
          pool,
          Number(request.params.id),
          { fingerprint, items: items.map((item) => ({ id: item })) },
          { answers, actor: accountOf(request).name, ...limits },
        );
        if (result.status !== 'applied' && result.status !== 'unchanged') {
          void reply.code(409);
        }
        return {
          result: describeResult(result),
          ...(result.status === 'stale' ? { preview: await describe(pool, result.plan) } : {}),
        };
      }),
  );

  api.get('/rules', async (): Promise<RuleList> => ({ rules: await listRules(pool) }));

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

function toLine(action: ActionSummary): ActionLine {
  const { id: actionId, label, actor, dbUser, at, source } = action;
  return { id: actionId, label, actor, dbUser, at, source, ...describeAction(action) };
}

function describe(pool: Pool, undo: Plan): Promise<PreviewView> {
  return describePlan(pool, undo, { maxRows: MAX_ROWS });
}
