import type { Pool } from 'pg';
import { loadSnapshot } from './loader.js';
import type { ReadLimits } from './loader/limits.js';
import { compareWithApproved, type Approved, type Comparison } from './planner/approval.js';
import type { Plan } from './planner/plan-types.js';
import { planUndo } from './planner/plan.js';
import { inTransaction } from './transaction.js';

/** Works out what undoing an action would do. Reads one consistent moment and changes nothing. */
export async function plan(pool: Pool, actionId: number, limits: ReadLimits = {}): Promise<Plan> {
  return inTransaction(
    pool,
    async (tx) => planUndo(await loadSnapshot(tx, actionId, limits)),
    'isolation level repeatable read read only',
    limits,
  );
}

/** Whether something that was approved could still be carried out, and the plan for it. */
export async function planApproved(
  pool: Pool,
  actionId: number,
  approved: Approved,
  limits: ReadLimits = {},
): Promise<Pick<Comparison, 'approved' | 'plan'>> {
  return inTransaction(
    pool,
    async (tx) => compareWithApproved(await loadSnapshot(tx, actionId, limits), approved),
    'isolation level repeatable read read only',
    limits,
  );
}
