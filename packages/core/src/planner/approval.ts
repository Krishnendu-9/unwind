import type { AskItem, AskReason, Plan } from './plan-types.js';
import { planUndo, type LateCopy } from './plan.js';
import { cellKey, type Snapshot } from './snapshot.js';

/** What `apply` needs to know about the preview that a person approved. A `Plan` has it all. */
export interface Approved {
  fingerprint: string;
  items: readonly { id: string }[];
}

export interface Comparison {
  /** Whether every decision is still the one that was approved. */
  approved: boolean;
  /** The plan as it is now, without new copies if it is approved. */
  plan: Plan;
  /** The snapshot that `plan` was made from. */
  snapshot: Snapshot;
  /** Copies that weren't in the preview. Nobody decided about them, so they are left alone. */
  newCopies: LateCopy[];
}

const COPY_REASONS: readonly AskReason[] = [
  'copied_value',
  'copied_after_change',
  'copy_same_as_before',
];

/**
 * Compares the situation now with the preview. A new copy, such as one more order with the wrong
 * price, changes nothing that was approved. In a busy shop there would always be one more.
 */
export function compareWithApproved(snapshot: Snapshot, approved: Approved): Comparison {
  const plan = planUndo(snapshot);
  if (plan.fingerprint === approved.fingerprint) {
    return { approved: true, plan, snapshot, newCopies: [] };
  }
  const known = new Set(approved.items.map(({ id }) => id));
  const newCopies = plan.items
    .filter(
      (item): item is AskItem =>
        item.kind === 'ask' && COPY_REASONS.includes(item.reason) && !known.has(item.id),
    )
    .map(({ table, pk, column = '' }) => ({ table, pk, column }));
  if (newCopies.length > 0) {
    const left = new Set(newCopies.map(({ table, pk, column }) => cellKey(table, pk, column)));
    const without: Snapshot = {
      ...snapshot,
      copies: snapshot.copies.filter(
        ({ table, pk, column }) => !left.has(cellKey(table, pk, column)),
      ),
    };
    const planWithout = planUndo(without);
    if (planWithout.fingerprint === approved.fingerprint) {
      return { approved: true, plan: planWithout, snapshot: without, newCopies };
    }
  }
  return { approved: false, plan, snapshot, newCopies: [] };
}
