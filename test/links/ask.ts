import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type Anthropic from '@anthropic-ai/sdk';
import { readSchema, SCHEMAS, type Links, type SchemaName } from './key.js';
import { question } from './question.js';

/** How often a schema is asked about if no complete answer comes back. */
const TRIES = 3;

interface Answer extends Links {
  /** Why each try ended. Only `end_turn` is a complete answer. */
  tries: string[];
  inputTokens: number;
  outputTokens: number;
}

export interface Answers {
  /** Identifies the questions. Any change to the model, the words or a schema changes it. */
  questions: string;
  askedOn: string;
  answers: Partial<Record<SchemaName, Answer>>;
}

type Reply = Pick<Anthropic.Message, 'content' | 'stop_reason' | 'usage'>;
export type Send = (params: Anthropic.MessageCreateParamsNonStreaming) => Promise<Reply>;

export function fingerprint(): string {
  const questions = SCHEMAS.map((name) => question(readSchema(name)));
  return createHash('sha256').update(JSON.stringify(questions)).digest('hex');
}

/**
 * Asks about every schema and saves each answer at once. A schema with a saved answer is never asked
 * about again, so nobody can repeat the test until the score is better.
 */
export async function askAll(send: Send, file: string): Promise<Answers> {
  const questions = fingerprint();
  const saved: Answers = existsSync(file)
    ? (JSON.parse(readFileSync(file, 'utf8')) as Answers)
    : { questions, askedOn: new Date().toISOString().slice(0, 10), answers: {} };
  if (saved.questions !== questions) {
    throw new Error(`The answers in ${file} belong to other questions. They must not be mixed.`);
  }
  for (const name of SCHEMAS) {
    if (!saved.answers[name]) {
      saved.answers[name] = await askOne(send, name);
      writeFileSync(file, `${JSON.stringify(saved, null, 2)}\n`);
    }
  }
  return saved;
}

/** If no try gives a complete answer, it counts as having found nothing. */
async function askOne(send: Send, name: SchemaName): Promise<Answer> {
  const answer: Answer = { copies: [], counters: [], tries: [], inputTokens: 0, outputTokens: 0 };
  while (answer.tries.length < TRIES) {
    const { content, stop_reason, usage } = await send(question(readSchema(name)));
    answer.tries.push(stop_reason ?? 'unknown');
    answer.inputTokens += usage.input_tokens;
    answer.outputTokens += usage.output_tokens;
    if (stop_reason === 'end_turn') {
      const text = content.findLast((block) => block.type === 'text')?.text ?? '';
      return { ...answer, ...(JSON.parse(text) as Links) };
    }
  }
  return answer;
}
