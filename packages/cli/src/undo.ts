import { readFile, writeFile } from 'node:fs/promises';
import {
  apply,
  plan,
  printable,
  renderPlan,
  renderResult,
  type Answer,
  type Answers,
  type Approved,
  type Plan,
  type QuestionGroup,
} from '@unwind/core';
import { parseId, UsageError } from './args.js';
import { confirm, EXIT, type Command, type Context } from './command.js';

/** A preview saved for a person to answer. The answers only count for this preview. */
interface PlanFile {
  action: number;
  /** Identifies the preview. `apply` compares it with the situation at that moment. */
  preview: string;
  questions: { id: string; title: string; explanation: string; choices: object; rows: string[] }[];
  answers: Record<string, Answer | null>;
}

export const planCommand: Command = {
  usage: 'plan <action> [--json] [--expand] [--save <file>]',
  summary: 'Preview an undo. Changes nothing',
  help: `  --json         print the whole plan as JSON
  --expand       show every row
  --save <file>  write the questions to a new file, to answer them for apply`,
  options: {
    json: { type: 'boolean' },
    expand: { type: 'boolean' },
    save: { type: 'string' },
  },
  prepare: (args, flags) => {
    const id = oneAction(args);
    return async ({ pool, out, err }) => {
      const preview = await plan(pool, id);
      out(
        flags.has('json')
          ? `${toJson(preview)}\n`
          : renderPlan(preview, { expand: flags.has('expand') }),
      );
      const file = flags.text('save');
      if (file !== undefined) {
        await save(file, preview);
        err(
          `Saved to ${file}. Fill in "answers" with keep or restore, then run: unwind apply ${id} --answers ${file}\n`,
        );
      }
      return preview.groups.length > 0 ? EXIT.needsAnswers : EXIT.ok;
    };
  },
};

export const applyCommand: Command = {
  usage: 'apply <action> [--answers <file>] [--yes] [--actor <name>]',
  summary: 'Undo an action',
  help: `  --answers <file>  use a preview saved by plan --save, with its answers filled in
  --yes             don't ask whether to go ahead. Open questions still need answers
  --actor <name>    who is undoing it. The name of the computer's user if left out`,
  options: {
    answers: { type: 'string' },
    yes: { type: 'boolean' },
    actor: { type: 'string' },
  },
  prepare: (args, flags) => {
    const id = oneAction(args);
    return async (context) => {
      const { pool, out, err, user } = context;
      const file = flags.text('answers');
      const decided =
        file === undefined ? await decideNow(context, id) : await readDecision(file, id);
      if (decided.open.length > 0) {
        err(
          [
            'Nothing was changed. These questions need an answer first:',
            ...decided.open.map(({ id: question, title }) => printable(`  [${question}] ${title}`)),
            file === undefined
              ? `Run: unwind plan ${id} --save answers.json`
              : `Fill them in with keep or restore in ${file}`,
            '',
          ].join('\n'),
        );
        return EXIT.needsAnswers;
      }
      if (file !== undefined && !flags.has('yes')) {
        out(renderPlan(await plan(pool, id)));
      }
      const refused = await confirm(context, flags, `Undo action ${id} now?`);
      if (refused !== undefined) {
        return refused;
      }
      const actor = flags.text('actor') ?? user;
      const result = await apply(pool, id, decided.approved, {
        answers: decided.answers,
        ...(actor === undefined ? {} : { actor }),
      });
      out(renderResult(result));
      switch (result.status) {
        case 'applied':
        case 'unchanged':
          return EXIT.ok;
        case 'stale':
          return EXIT.stale;
        case 'already_undone':
        case 'failed':
        case 'needs_second_person': // Only the server sets a limit.
          return EXIT.failed;
      }
    };
  },
};

/** JSON may hold most control characters as they are. Written as numbers, they do nothing. */
function toJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/[^\n -~]/gu, (letter) =>
    printable(letter) === letter
      ? letter
      : Array.from(
          { length: letter.length },
          (_, n) => `\\u${letter.charCodeAt(n).toString(16).padStart(4, '0')}`,
        ).join(''),
  );
}

function oneAction(args: readonly string[]): number {
  const [text, ...rest] = args;
  if (text === undefined || rest.length > 0) {
    throw new UsageError('Give the number of one action. unwind log lists them.');
  }
  return parseId(text, 'action');
}

interface Decision {
  approved: Approved;
  answers: Answers;
  /** Questions without an answer. */
  open: { id: string; title: string }[];
}

/** Shows a preview and asks its questions, if somebody is there to answer. */
async function decideNow({ pool, out, ask }: Context, id: number): Promise<Decision> {
  const preview = await plan(pool, id);
  out(renderPlan(preview));
  if (!ask) {
    return { approved: preview, answers: {}, open: preview.groups };
  }
  const answers: Record<string, Answer> = {};
  for (const group of preview.groups) {
    answers[group.id] = await askGroup(ask, group);
  }
  return { approved: preview, answers, open: [] };
}

async function askGroup(
  ask: NonNullable<Context['ask']>,
  { id, options, defaultAnswer }: QuestionGroup,
): Promise<Answer> {
  // With one possible answer there is nothing to ask. The preview has explained it.
  if (options.length < 2) {
    return defaultAnswer;
  }
  const choices = options.map(({ value }) => value).join(' or ');
  for (;;) {
    const reply = (await ask(`[${id}] ${choices}? Enter means ${defaultAnswer}: `))
      .trim()
      .toLowerCase();
    if (reply === '') {
      return defaultAnswer;
    }
    const chosen = options.find(({ value }) => value === reply || value[0] === reply);
    if (chosen) {
      return chosen.value;
    }
  }
}

async function save(path: string, { action, fingerprint, groups }: Plan): Promise<void> {
  const file: PlanFile = {
    action: action.id,
    preview: fingerprint,
    questions: groups.map(({ id, title, explanation, options, itemIds }) => ({
      id,
      title,
      explanation,
      choices: Object.fromEntries(options.map(({ value, label }) => [value, label])),
      rows: itemIds,
    })),
    answers: Object.fromEntries(groups.map(({ id }) => [id, null])),
  };
  try {
    // An existing file may hold somebody's answers.
    await writeFile(path, `${toJson(file)}\n`, { flag: 'wx' });
  } catch (error) {
    throw error instanceof Error && 'code' in error && error.code === 'EEXIST'
      ? new Error(`${path} already exists. Choose another name, or delete it first.`)
      : error;
  }
}

async function readDecision(path: string, id: number): Promise<Decision> {
  let file: unknown;
  try {
    file = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new UsageError(`Can't read ${path}: ${error instanceof Error ? error.message : ''}`);
  }
  if (!isPlanFile(file)) {
    throw new UsageError(
      `${path} was not written by unwind plan --save. Answers only count for the preview they were given for.`,
    );
  }
  if (file.action !== id) {
    throw new UsageError(`${path} is about action ${file.action}, not action ${id}`);
  }
  const answers: Record<string, Answer> = {};
  for (const [question, answer] of Object.entries(file.answers)) {
    if (answer !== null) {
      answers[question] = answer;
    }
  }
  return {
    approved: {
      fingerprint: file.preview,
      items: file.questions.flatMap(({ rows }) => rows.map((row) => ({ id: row }))),
    },
    answers,
    open: file.questions.filter(
      (question) => !answers[question.id] && !question.rows.every((row) => answers[row]),
    ),
  };
}

function isPlanFile(file: unknown): file is PlanFile {
  if (typeof file !== 'object' || file === null) {
    return false;
  }
  const { action, preview, questions, answers } = file as Partial<Record<keyof PlanFile, unknown>>;
  return (
    typeof action === 'number' &&
    typeof preview === 'string' &&
    typeof answers === 'object' &&
    answers !== null &&
    Array.isArray(questions) &&
    questions.every((question: unknown) => {
      const { id, title, rows } = (question ?? {}) as Record<string, unknown>;
      return (
        typeof id === 'string' &&
        typeof title === 'string' &&
        Array.isArray(rows) &&
        rows.every((row) => typeof row === 'string')
      );
    })
  );
}
