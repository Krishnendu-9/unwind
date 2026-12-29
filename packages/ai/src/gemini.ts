import type { Question } from './question.js';

const ADDRESS = 'https://generativelanguage.googleapis.com/v1beta/interactions';
/** The version of Google's request format that this was written for. */
const REVISION = '2026-05-20';
/** Too many requests, or a fault at Google's end. Neither is an answer. */
const WORTH_WAITING = [429, 500, 502, 503, 504];
const ATTEMPTS = 5;
/** How long to wait for one reply, in milliseconds. */
const PATIENCE = 120_000;

export interface GeminiOptions {
  key: string;
  /** Told why it waits before it tries again. */
  say: (text: string) => void;
  /** How long to wait before trying again, in milliseconds. */
  pause?: number;
}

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
export async function askGemini(
  question: Question,
  { key, say, pause = 30_000 }: GeminiOptions,
): Promise<Reply> {
  for (let attempt = 1; ; attempt += 1) {
    let problem: string;
    try {
      const response = await fetch(ADDRESS, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'api-revision': REVISION,
          'x-goog-api-key': key,
        },
        body: JSON.stringify(question),
        signal: AbortSignal.timeout(PATIENCE),
      });
      if (response.ok) {
        return read((await response.json()) as Interaction);
      }
      problem = `Gemini answered ${response.status}: ${reasonIn(await response.text())}`;
      if (!WORTH_WAITING.includes(response.status)) {
        attempt = ATTEMPTS;
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'TimeoutError')) {
        throw unreachable(error);
      }
      problem = `Gemini didn't reply within ${PATIENCE / 1_000} seconds`;
    }
    if (attempt === ATTEMPTS) {
      throw new Error(problem);
    }
    say(`${problem}. Trying again in ${pause / 1_000} seconds.`);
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

/** Google explains a refusal in JSON. Anything else is shortened and shown as it is. */
function reasonIn(body: string): string {
  let reason = body;
  try {
    const { error } = JSON.parse(body) as { error?: { message?: unknown } };
    if (typeof error?.message === 'string') {
      reason = error.message;
    }
  } catch {
    // Not JSON, for example a page from a proxy.
  }
  return reason.trim().slice(0, 300).replace(/\.$/, '');
}

/** `fetch` only says "fetch failed" and hides the reason inside. */
function unreachable(error: unknown): Error {
  const cause = error instanceof Error ? (error.cause ?? error) : error;
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new Error(`Gemini can't be reached: ${reason}`, { cause: error });
}
