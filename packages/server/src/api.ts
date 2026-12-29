import type { Account, Answer, PreviewView, ResultView, StoredRule } from '@unwind/core';

// What goes over the wire. The page uses these types too, so this file has no code.

/** Who the access token belongs to. */
export type Me = Account;

export interface ActionLine {
  id: number;
  label: string | null;
  actor: string | null;
  /** The database user that was connected. Null for actions from before this was recorded. */
  dbUser: string | null;
  at: string;
  /** Where it came from. `unwind` for an undo, `unknown` for a change without a description. */
  source: string;
  /** Such as "2 products changed". */
  changes: string;
  /** Such as "Undone by action 5.", or null. */
  undone: string | null;
}

export interface ActionList {
  actions: ActionLine[];
  /** Whether there are older ones. */
  more: boolean;
}

/** What a person approved. The answers only count for the preview with this fingerprint. */
export interface ApplyRequest {
  fingerprint: string;
  /** The `itemIds` of every question in the preview. */
  items: string[];
  /** By question or by item. Whatever has no answer is kept as it is. */
  answers?: Record<string, Answer>;
}

export interface ApplyResponse {
  result: ResultView;
  /** The new preview, if something changed after the one that was approved. */
  preview?: PreviewView;
}

export interface RuleList {
  rules: StoredRule[];
}

export interface ErrorResponse {
  error: string;
}
