import type { Account, Answer, PreviewView, ResultView, StoredRule } from '@unwind/core';

// What goes over the wire. The page uses these types too, so this file has no code.

/** Who the access token belongs to. */
export interface Me extends Account {
  /** When the access token runs out, or null if it never does. */
  expiresAt: string | null;
  /** The only tables that this account sees, or null if it sees all. */
  tables: string[] | null;
}

/** How people can sign in here. Anyone may ask. */
export interface SignInOptions {
  /** Whether the company's account works. An access token always does. */
  company: boolean;
  /** Whether this browser already has done that. */
  signedIn: boolean;
}

export interface PreviewResponse extends PreviewView {
  /**
   * Somebody asked for exactly this undo, and somebody else has to confirm it. That is done by
   * approving this preview with the same answers.
   */
  request: { by: string; at: string; own: boolean; answers: Record<string, Answer> } | null;
}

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
  /** Whether there may be older ones. */
  more: boolean;
  /** For these, give this as `before`. A page can have no actions and not be the last one. */
  next: number | null;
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
  preview?: PreviewResponse;
}

export interface RuleList {
  rules: StoredRule[];
}

export interface ErrorResponse {
  error: string;
  /** To find the reason in the log of the server, if that is where it is. */
  requestId?: string;
}
