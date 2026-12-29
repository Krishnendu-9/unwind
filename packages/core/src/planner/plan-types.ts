import type { Cells, JsonText } from './values.js';

/** One change the undo makes to the database. */
export type Write =
  | {
      kind: 'restore_value';
      table: string;
      pk: JsonText;
      column: string;
      from: JsonText;
      to: JsonText;
    }
  | {
      kind: 'reverse_delta';
      table: string;
      pk: JsonText;
      column: string;
      /** What the action added. The undo subtracts it from whatever the value is by then. */
      delta: JsonText;
      from: JsonText;
      expectedAfter: JsonText;
    }
  | { kind: 'reinsert_row'; table: string; pk: JsonText; row: Cells }
  | { kind: 'delete_row'; table: string; pk: JsonText };

export type AskReason =
  | 'changed_later'
  | 'changed_unrecorded'
  | 'same_as_before'
  | 'below_minimum'
  | 'not_a_number'
  | 'copied_value'
  | 'copied_after_change'
  | 'copy_same_as_before'
  | 'key_changed'
  | 'key_taken'
  | 'unique_taken'
  | 'parent_missing'
  | 'cycle'
  | 'recreated_later'
  | 'changed_after_insert'
  | 'still_referenced'
  | 'schema_changed'
  | 'needs_other_answer'
  | 'not_recorded';

export type NoteReason =
  | 'already_back'
  | 'already_deleted'
  | 'deleted_later'
  | 'key_changed_later'
  | 'not_tracked'
  | 'unclear_history';

/** `keep` leaves the data as it is now. `restore` carries out the item's `write`. */
export type Answer = 'keep' | 'restore';

export interface ActorRef {
  actionId: number;
  actor: string | null;
  label: string | null;
  at: string;
}

/** Writes in the same step don't depend on each other. Lower steps run first. */
export type WriteItem = { id: string; step: number } & Write;

export interface AskItem {
  kind: 'ask';
  id: string;
  groupId: string;
  reason: AskReason;
  table: string;
  pk: JsonText;
  column?: string;
  /** Null if undoing this item isn't possible. Then `keep` is the only answer. */
  write: Write | null;
  laterBy: ActorRef[];
}

export interface NoteItem {
  kind: 'note';
  id: string;
  reason: NoteReason;
  table: string;
  pk: JsonText;
  column?: string;
}

export type PlanItem = WriteItem | AskItem | NoteItem;

export interface QuestionGroup {
  id: string;
  title: string;
  explanation: string;
  itemIds: string[];
  options: { value: Answer; label: string }[];
  /** Always the answer that changes nothing. */
  defaultAnswer: 'keep';
}

export interface Warning {
  kind:
    | 'already_undone'
    | 'app_triggers'
    | 'broken_rule'
    | 'counter_assumption'
    | 'erased'
    | 'external'
    | 'late_copies'
    | 'no_rules'
    | 'not_recorded'
    | 'refused'
    | 'uncovered_event'
    | 'unchecked_index'
    | 'untrusted_code'
    | 'unrecorded_children';
  message: string;
}

/** A later change that the undo leaves alone. */
export interface KeptChange {
  table: string;
  column: string;
  rows: number;
  by: ActorRef;
}

export interface Plan {
  action: { id: number; label: string | null; actor: string | null; at: string };
  /** Writes first, in the order they must run, then questions, then notes. */
  items: PlanItem[];
  groups: QuestionGroup[];
  warnings: Warning[];
  kept: KeptChange[];
  /** True if foreign key checks have to wait until the end of the transaction. */
  deferConstraints: boolean;
  /** Changes whenever a decision in this plan would. */
  fingerprint: string;
  summary: { writes: number; asks: number; notes: number };
}
