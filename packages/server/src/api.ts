import type { Answer, PreviewView, ResultView, StoredRule } from '@unwind/core';

// What goes over the wire. The page uses these types too, so this file has no code.

export interface ActionLine {
  id: number;
  label: string | null;
  actor: string | null;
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
  /** Who is undoing it. */
  actor: string;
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
