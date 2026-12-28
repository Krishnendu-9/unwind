import {
  addRule,
  apply,
  approveRule,
  describeAction,
  describePreview,
  describeResult,
  getAction,
  listActions,
  listRules,
  plan,
  rejectRule,
  rowNames,
  type ActionSummary,
  type NewRule,
  type Plan,
  type PreviewView,
} from '@unwind/core';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { ActionLine, ActionList, ApplyRequest, ApplyResponse, RuleList } from './api.js';

/** Rows listed under one line of a preview. The line says how many there are. */
const MAX_ROWS = 200;
const PAGE = 50;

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
    actor: name,
  },
  ['fingerprint', 'items', 'actor'],
);

const column = { table: name, column: name, createdBy: name };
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

/** Every address of the API. Whoever gets here has shown the token. */
export function addRoutes(api: FastifyInstance, pool: Pool): void {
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
    async ({ params }) => getAction(pool, Number(params.id)),
  );

  api.post<{ Params: { id: string } }>(
    '/actions/:id/plan',
    { schema: { params: oneId } },
    async ({ params }) => describe(pool, await plan(pool, Number(params.id))),
  );

  api.post<{ Params: { id: string }; Body: ApplyRequest }>(
    '/actions/:id/apply',
    { schema: { params: oneId, body: applyBody } },
    async ({ params, body }, reply): Promise<ApplyResponse> => {
      const { fingerprint, items, answers = {}, actor } = body;
      const result = await apply(
        pool,
        Number(params.id),
        { fingerprint, items: items.map((item) => ({ id: item })) },
        { answers, actor },
      );
      if (result.status !== 'applied' && result.status !== 'unchanged') {
        void reply.code(409);
      }
      return {
        result: describeResult(result),
        ...(result.status === 'stale' ? { preview: await describe(pool, result.plan) } : {}),
      };
    },
  );

  api.get('/rules', async (): Promise<RuleList> => ({ rules: await listRules(pool) }));

  api.post<{ Body: NewRule }>('/rules', { schema: { body: newRule } }, async ({ body }, reply) => {
    void reply.code(201);
    return { id: await addRule(pool, body) };
  });

  const byBody = object({ by: name });
  api.post<{ Params: { id: string }; Body: { by?: string } }>(
    '/rules/:id/approve',
    { schema: { params: oneId, body: byBody } },
    async ({ params, body }) => {
      await approveRule(pool, Number(params.id), body);
      return { id: Number(params.id), status: 'approved' };
    },
  );

  api.post<{ Params: { id: string } }>(
    '/rules/:id/reject',
    { schema: { params: oneId } },
    async ({ params }) => {
      await rejectRule(pool, Number(params.id));
      return { id: Number(params.id), status: 'rejected' };
    },
  );
}

function toLine(action: ActionSummary): ActionLine {
  const { id: actionId, label, actor, at, source } = action;
  return { id: actionId, label, actor, at, source, ...describeAction(action) };
}

/** Puts a plan into words. What an action changed never changes, so its names can be read later. */
async function describe(pool: Pool, undo: Plan): Promise<PreviewView> {
  const { rows } = await getAction(pool, undo.action.id);
  return describePreview(undo, { names: rowNames(rows), maxRows: MAX_ROWS });
}
