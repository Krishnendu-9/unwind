import type { Question } from './question.js';

const ADDRESS = 'https://generativelanguage.googleapis.com/v1beta/interactions';
/** The version of Google's request format that this was written for. */
const REVISION = '2026-05-20';
/** Too many requests, or a fault at Google's end. Neither is an answer. */
const WORTH_WAITING = [429, 500, 502, 503, 504];
const ATTEMPTS = 5;

export interface Reply {
  /** Only `completed` is a complete answer. */
  status: string;
  text: string;
  inputTokens: number;
  outputTokens: number;
}

/** The parts of Google's reply that are used here. */
interface Interaction {
  status: string;
  steps?: { type: string; content?: { type: string; text?: string }[] }[];
  usage?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
    total_thought_tokens?: number;
  };
}

/** Asks Gemini one question. The free tier allows few requests a minute, so it waits if told to. */
export async function askGemini(question: Question, pause = 30_000): Promise<Reply> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    throw new Error('Set GEMINI_API_KEY first. test/links/README.md says how.');
  }
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetch(ADDRESS, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'api-revision': REVISION,
        'x-goog-api-key': key,
      },
      body: JSON.stringify(question),
      signal: AbortSignal.timeout(300_000),
    });
    if (response.ok) {
      return read((await response.json()) as Interaction);
    }
    if (attempt === ATTEMPTS || !WORTH_WAITING.includes(response.status)) {
      throw new Error(`Gemini answered ${response.status}: ${await response.text()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}

function read({ status, steps = [], usage = {} }: Interaction): Reply {
  const text = steps
    .filter(({ type }) => type === 'model_output')
    .flatMap(({ content = [] }) => content.map((part) => part.text ?? ''))
    .join('');
  return {
    status,
    text,
    inputTokens: usage.total_input_tokens ?? 0,
    outputTokens: (usage.total_output_tokens ?? 0) + (usage.total_thought_tokens ?? 0),
  };
}
