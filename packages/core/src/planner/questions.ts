import type { Draft } from './classify.js';
import type { ActorRef, AskItem, QuestionGroup } from './plan-types.js';
import { rowKey, type Snapshot } from './snapshot.js';
import type { JsonText } from './values.js';
import { count, optionLabels, plain, QUESTIONS, showActors } from './words.js';

export function itemId(prefix: string, table: string, pk: JsonText, column?: string): string {
  return `${prefix} ${rowKey(table, pk)}${column === undefined ? '' : ` ${column}`}`;
}

/** The row that has a deleted row's key now can have a question too, and needs another id. */
export function askId({ ask, table, pk, column }: Draft): string {
  return itemId(ask === 'key_taken' ? 'ask deleted' : 'ask', table, pk, column);
}

/** Puts questions that a person would answer the same way into one group. */
export function groupQuestions(
  drafts: readonly Draft[],
  snapshot: Snapshot,
): { asks: AskItem[]; groups: QuestionGroup[] } {
  const grouped = new Map<string, { drafts: Draft[]; laterBy: ActorRef[] }>();
  for (const draft of drafts) {
    const laterBy = [...new Set(draft.laterBy)].map((id) => actorRef(id, snapshot));
    const actors = laterBy.map(({ actor }) => actor ?? '').sort();
    const key = JSON.stringify([
      draft.ask,
      draft.table,
      draft.column,
      draft.write !== null,
      actors,
    ]);
    const group = grouped.get(key) ?? { drafts: [], laterBy: [] };
    group.drafts.push(draft);
    group.laterBy = group.laterBy.concat(laterBy);
    grouped.set(key, group);
  }

  const asks: AskItem[][] = [];
  const groups: QuestionGroup[] = [];
  for (const group of grouped.values()) {
    const [first] = group.drafts;
    const reason = first?.ask;
    if (!first || !reason) {
      continue;
    }
    const groupId = `q${groups.length + 1}`;
    const items = group.drafts.map((draft): AskItem => ({
      kind: 'ask',
      id: askId(draft),
      groupId,
      reason,
      table: draft.table,
      pk: draft.pk,
      ...(draft.column === undefined ? {} : { column: draft.column }),
      write: draft.write,
      laterBy: [...new Set(draft.laterBy)].map((id) => actorRef(id, snapshot)),
    }));
    asks.push(items);
    groups.push({
      id: groupId,
      title: QUESTIONS[reason].title(
        count(items.length, first.table),
        plain(first.column ?? ''),
        showActors(group.laterBy),
      ),
      explanation: QUESTIONS[reason].explanation,
      itemIds: items.map(({ id }) => id),
      options: optionLabels(reason, first.write !== null),
      defaultAnswer: 'keep',
    });
  }
  return { asks: asks.flat(), groups };
}

export function actorRef(actionId: number, snapshot: Snapshot): ActorRef {
  const action = snapshot.laterActions[actionId];
  if (!action) {
    throw new Error(`The snapshot is missing action ${actionId}`);
  }
  return { actionId, actor: action.actor, label: action.label, at: action.at };
}
