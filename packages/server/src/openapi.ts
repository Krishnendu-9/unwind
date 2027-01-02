import { applyBody, listQuery, newRule, nothing, object, oneId } from './schemas.js';

// The API in the form that other tools read: https://spec.openapis.org/oas/v3.1.1.html
// The tests compare every answer of the server with this.

type Schema = Readonly<Record<string, unknown>>;

const text = { type: 'string' };
const maybeText = { type: ['string', 'null'] };
const whole = { type: 'integer' };
const yesOrNo = { type: 'boolean' };
const time = { type: 'string', format: 'date-time' };
const maybeTime = { type: ['string', 'null'], format: 'date-time' };
const answer = { enum: ['keep', 'restore'] };
const list = (items: Schema): Schema => ({ type: 'array', items });
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const orNull = (schema: Schema): Schema => ({ anyOf: [schema, { type: 'null' }] });
/** An object that always has all of its fields. */
const all = (properties: object): Schema => object(properties, Object.keys(properties));

/** One row, as PostgreSQL writes it: each column with its value as JSON text, such as `"10.00"`. */
const cells = { type: 'object', additionalProperties: text };
const operation = { enum: ['I', 'U', 'D'], description: 'Inserted, updated or deleted' };
const maybeCells = { ...cells, type: ['object', 'null'] };

const rows = {
  total: { ...whole, description: 'How many rows there are. `rows` may have fewer.' },
  rows: list(ref('Row')),
};
const line = list(ref('Line'));
const preview = {
  action: all({ id: whole, label: maybeText, actor: maybeText, at: time }),
  fingerprint: { type: 'string', description: 'Needed to approve exactly this preview' },
  alreadyUndone: yesOrNo,
  changes: { ...line, description: 'What the undo does without asking' },
  kept: { ...line, description: 'Later changes that stay' },
  questions: list(ref('Question')),
  notes: list(text),
  warnings: list(text),
  request: {
    ...orNull(
      all({
        by: text,
        at: time,
        own: yesOrNo,
        answers: { type: 'object', additionalProperties: answer },
      }),
    ),
    description: 'Somebody asked for exactly this undo, and somebody else has to confirm it',
  },
};
const source = { enum: ['app', 'unwind', 'unknown'] };

const schemas = {
  Error: object(
    {
      error: { type: 'string', description: 'For a person to read' },
      requestId: { type: 'string', description: 'The same number is in the log of the server' },
    },
    ['error'],
  ),
  Me: all({
    name: text,
    role: { enum: ['viewer', 'operator', 'admin'] },
    expiresAt: { ...maybeTime, description: 'When the access token runs out' },
    tables: { type: ['array', 'null'], items: text, description: 'Null if it sees all' },
  }),
  ActionList: all({
    actions: list(
      all({
        id: whole,
        label: maybeText,
        actor: maybeText,
        dbUser: maybeText,
        at: time,
        source,
        changes: { type: 'string', description: 'Such as "2 products changed"' },
        undone: { ...maybeText, description: 'Such as "Undone by action 5."' },
      }),
    ),
    more: { ...yesOrNo, description: 'Whether there may be older ones' },
    next: { type: ['integer', 'null'], description: 'Give this as `before` to get them' },
  }),
  Action: all({
    id: whole,
    label: maybeText,
    actor: maybeText,
    source,
    at: time,
    dbUser: maybeText,
    changes: list(all({ table: text, op: operation, rows: whole })),
    undoes: { type: ['integer', 'null'] },
    undoneBy: list(whole),
    rows: list(
      all({
        table: text,
        op: operation,
        pk: { type: 'string', description: 'The primary key before the action, as JSON text' },
        before: maybeCells,
        after: maybeCells,
        changed: list(text),
        unrecorded: list(text),
      }),
    ),
    erased: list(all({ table: text, changes: whole })),
    refusals: list(all({ label: maybeText, reason: maybeText, actor: maybeText, at: time })),
    refusalsMissing: yesOrNo,
  }),
  Row: all({
    key: text,
    name: maybeText,
    now: maybeText,
    undone: maybeText,
    by: maybeText,
    at: maybeTime,
  }),
  Line: all({ text, at: maybeTime, ...rows }),
  Question: all({
    id: text,
    title: text,
    explanation: text,
    itemIds: list(text),
    options: list(all({ value: answer, label: text })),
    defaultAnswer: { const: 'keep' },
    ...rows,
  }),
  Preview: all(preview),
  Result: object(
    {
      result: all({
        status: {
          enum: [
            'applied',
            'unchanged',
            'stale',
            'already_undone',
            'needs_second_person',
            'failed',
          ],
        },
        message: text,
        undoActionId: { type: ['integer', 'null'] },
        done: list(text),
        left: list(text),
        info: list(text),
      }),
      preview: { ...ref('Preview'), description: 'The new preview, if something has changed' },
    },
    ['result'],
  ),
  Rule: all({
    id: whole,
    kind: { enum: ['counter', 'copy', 'ignore', 'external', 'redact'] },
    table: text,
    column: text,
    sourceTable: maybeText,
    sourceColumn: maybeText,
    join: { type: ['object', 'null'], additionalProperties: text },
    minValue: maybeText,
    status: { enum: ['suggested', 'approved', 'rejected'] },
    origin: { enum: ['human', 'ai'] },
    note: maybeText,
    createdBy: maybeText,
    approvedBy: maybeText,
  }),
  Health: all({ status: text }),
};

interface Response {
  description: string;
  content?: object;
  headers?: object;
}
const json = (description: string, schema: Schema): Response => ({
  description,
  content: { 'application/json': { schema } },
});
const error = (description: string): Response => json(description, ref('Error'));

const PROBLEMS = {
  400: error('The request makes no sense'),
  401: error('The access token is missing, wrong or has run out'),
  403: error('The account may not do this, or the undo would not be safe. Nothing was changed'),
  404: error('There is no such action'),
  409: error('The rule exists already'),
  413: error('The request is too large'),
  415: error('The body is not JSON'),
  422: error("The answers can't be carried out, or too many rows are involved"),
  429: {
    ...error('Too many requests. Nothing was changed'),
    headers: {
      'retry-after': {
        description: 'How many seconds to wait',
        schema: { type: 'integer', minimum: 1 },
      },
    },
  },
  500: error('A fault in the server'),
  503: error("The database can't be used, or this took too long"),
};

/** Everything behind the guard can end in these ways. */
const ALWAYS = [401, 429, 500, 503] as const;

function answers(
  good: Record<number, Response>,
  ...others: (keyof typeof PROBLEMS)[]
): Record<string, Response> {
  const problems = [...others, ...ALWAYS].map((status) => [status, PROBLEMS[status]] as const);
  return Object.fromEntries([...problems, ...Object.entries(good)]);
}

const parameters = (where: 'path' | 'query', { properties, required }: Schema): object[] =>
  Object.entries(properties as object).map(([name, schema]: [string, unknown]) => ({
    name,
    in: where,
    required: (required as string[]).includes(name),
    schema,
  }));
const body = (schema: Schema, required = true): object => ({
  required,
  content: { 'application/json': { schema } },
});
const inPath = parameters('path', oneId);

const paths = {
  '/api/me': {
    get: {
      operationId: 'getAccount',
      summary: 'Whose access token this is',
      responses: answers({ 200: json('The account', ref('Me')) }),
    },
  },
  '/api/actions': {
    get: {
      operationId: 'listActions',
      summary: 'What was done, newest first',
      parameters: parameters('query', listQuery),
      responses: answers({ 200: json('The actions', ref('ActionList')) }, 400),
    },
  },
  '/api/actions/{id}': {
    get: {
      operationId: 'getAction',
      summary: 'One action with every row it changed',
      parameters: inPath,
      responses: answers({ 200: json('The action', ref('Action')) }, 400, 404, 422),
    },
  },
  '/api/actions/{id}/plan': {
    post: {
      operationId: 'previewUndo',
      summary: 'What an undo would do. Changes nothing',
      parameters: inPath,
      responses: answers(
        { 200: json('The preview', ref('Preview')) },
        ...([400, 403, 404, 413, 415, 422] as const),
      ),
    },
  },
  '/api/actions/{id}/apply': {
    post: {
      operationId: 'undo',
      summary: 'Undoes the action as it was previewed. Needs the role operator',
      parameters: inPath,
      requestBody: body(applyBody),
      responses: answers(
        {
          200: json('Done, or there was nothing to change', ref('Result')),
          202: json('Not done yet. Somebody else has to confirm it', ref('Result')),
          409: json('Not undone. `result` says why', ref('Result')),
        },
        ...([400, 403, 404, 413, 415, 422] as const),
      ),
    },
  },
  '/api/rules': {
    get: {
      operationId: 'listRules',
      summary: 'All rules',
      responses: answers({ 200: json('The rules', all({ rules: list(ref('Rule')) })) }),
    },
    post: {
      operationId: 'addRule',
      summary: 'Adds a rule that applies at once. Needs the role admin',
      requestBody: body(newRule),
      responses: answers(
        { 201: json('The rule was added', all({ id: whole })) },
        ...([400, 403, 409, 413, 415] as const),
      ),
    },
  },
  ...Object.fromEntries(
    (
      [
        // Somebody may have added the same rule again in the meantime.
        ['approve', 'approved', 'Uses a suggested or rejected rule', [409]],
        ['reject', 'rejected', 'Stops using a rule', []],
      ] as const
    ).map(([what, status, summary, others]) => [
      `/api/rules/{id}/${what}`,
      {
        post: {
          operationId: `${what}Rule`,
          summary: `${summary}. Needs the role admin`,
          parameters: inPath,
          requestBody: body(nothing, false),
          responses: answers(
            { 200: json('Done', all({ id: whole, status: { const: status } })) },
            ...([400, 403, 413, 415] as const),
            ...others,
          ),
        },
      },
    ]),
  ),
  '/healthz': {
    get: {
      operationId: 'isRunning',
      summary: 'Whether the process works',
      security: [],
      responses: { 200: json('It does', ref('Health')) },
    },
  },
  '/readyz': {
    get: {
      operationId: 'isReady',
      summary: 'Whether the database can be used',
      security: [],
      responses: {
        200: json('It can', ref('Health')),
        503: json('Not now', ref('Health')),
      },
    },
  },
  '/metrics': {
    get: {
      operationId: 'getMetrics',
      summary: 'Numbers for Prometheus',
      responses: answers({
        200: { description: 'The numbers', content: { 'text/plain': { schema: text } } },
      }),
    },
  },
};

export const openApi = {
  openapi: '3.1.0',
  info: {
    title: 'Unwind',
    version: '0.1.0',
    description: 'Undo one past action in a PostgreSQL database and keep all later work.',
    license: { name: 'MIT', identifier: 'MIT' },
  },
  servers: [{ url: '/' }],
  security: [{ token: [] }],
  paths,
  components: {
    securitySchemes: {
      token: { type: 'http', scheme: 'bearer', description: 'From `unwind user add`' },
    },
    schemas,
  },
};
