import { askGemini, type GeminiOptions } from './gemini.js';
import { question } from './question.js';

/** The model that is asked. */
export const MODEL = question('').model;

const COPY = ['table', 'column', 'sourceTable', 'sourceColumn', 'through', 'reason'] as const;
const COUNTER = ['table', 'column', 'reason'] as const;

type Texts<Names extends readonly string[]> = Record<Names[number], string>;

export interface Links {
  /** Columns whose value was taken from the row that `through` points to. */
  copies: Texts<typeof COPY>[];
  /** Numbers that only change by adding or subtracting. */
  counters: Texts<typeof COUNTER>[];
}

/** Asks the model which columns are copies and counters. It gets `tables` and nothing else. */
export async function findLinks(tables: string, options: GeminiOptions): Promise<Links> {
  const { status, text } = await askGemini(question(tables), options);
  if (status !== 'completed') {
    throw new Error(`Gemini's answer isn't complete (${status}). Try again, or name fewer tables.`);
  }
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    // Handled below, like any other answer in the wrong form.
  }
  const { copies, counters } = (answer ?? {}) as Partial<Record<keyof Links, unknown>>;
  if (!isListOf(COPY, copies) || !isListOf(COUNTER, counters)) {
    throw new Error(
      "Gemini's answer can't be used, because it isn't in the agreed form. Try again.",
    );
  }
  return { copies, counters };
}

/** The model is told the form, but what comes from outside is checked anyway. */
function isListOf<Names extends readonly string[]>(
  names: Names,
  value: unknown,
): value is Texts<Names>[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item: unknown) =>
        typeof item === 'object' &&
        item !== null &&
        names.every((name) => typeof (item as Record<string, unknown>)[name] === 'string'),
    )
  );
}
