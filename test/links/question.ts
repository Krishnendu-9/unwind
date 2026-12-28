import type Anthropic from '@anthropic-ai/sdk';

const INSTRUCTIONS = `You are given the tables of a PostgreSQL database that an application uses: only the names, types and keys, without any data. Find two kinds of columns.

A copy: when the application writes a row, it takes the value from a column of another row that this row points to, and stores it. If the original changes later, the stored value stays as it was.

A counter: a number that the application changes by adding to it or subtracting from it, because something happened.

These are neither:
- primary keys, and columns that point to another table
- values that are calculated, such as totals and averages
- values that people type in or set directly
- columns that only have the same or a similar name as another column

For each copy, also name the column that says which row the value came from.

A person checks every suggestion before it is used. Missing one is bad, but a wrong one wastes that person's time. It is fine to find nothing. Give a reason of one short sentence for each.`;

const text = { type: 'string' };

function listOf(...names: string[]): object {
  return {
    type: 'array',
    items: {
      type: 'object',
      properties: Object.fromEntries(names.map((name) => [name, text])),
      required: names,
      additionalProperties: false,
    },
  };
}

/** Everything that is sent for one schema. The model, the settings and the words are all fixed. */
export function question(sql: string): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model: 'claude-opus-5-6',
    max_tokens: 16_000,
    system: INSTRUCTIONS,
    messages: [{ role: 'user', content: sql }],
    output_config: {
      effort: 'high',
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: {
            copies: listOf('table', 'column', 'sourceTable', 'sourceColumn', 'through', 'reason'),
            counters: listOf('table', 'column', 'reason'),
          },
          required: ['copies', 'counters'],
          additionalProperties: false,
        },
      },
    },
  };
}
