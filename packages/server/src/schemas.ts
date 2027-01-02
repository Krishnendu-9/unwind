// What a request may hold. Fastify turns away everything else, and the description of the API shows
// the same objects, so that the two can't differ.

type Schema = Readonly<Record<string, unknown>>;

export function object(properties: object, required: readonly string[] = []): Schema {
  return { type: 'object', properties, required, additionalProperties: false };
}

// Numbers in an address arrive as text.
const id = { type: 'string', pattern: '^[1-9]\\d{0,8}$' };
const name = { type: 'string', minLength: 1, maxLength: 200 };
const names = { type: 'array', items: name, minItems: 1 };

export const oneId = object({ id }, ['id']);

export const listQuery = object({
  before: id,
  limit: { type: 'string', pattern: '^([1-9]\\d?|1\\d\\d|200)$' },
  actor: name,
});

export const applyBody = object(
  {
    fingerprint: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    items: { type: 'array', items: { type: 'string' } },
    answers: { type: 'object', additionalProperties: { enum: ['keep', 'restore'] } },
  },
  ['fingerprint', 'items'],
);

const column = { table: name, column: name };
export const newRule = {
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

// Nothing has to be sent. If something is, it must not look as if it had an effect.
export const nothing = { ...object({}), type: ['object', 'null'] };
