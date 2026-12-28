import type { Pool } from 'pg';
import { loadSnapshot } from './loader.js';
import type { Plan } from './planner/plan-types.js';
import { planUndo } from './planner/plan.js';
import { inTransaction } from './transaction.js';

/** Works out what undoing an action would do. Reads one consistent moment and changes nothing. */
export async function plan(pool: Pool, actionId: number): Promise<Plan> {
  return inTransaction(
    pool,
    async (tx) => planUndo(await loadSnapshot(tx, actionId)),
    'isolation level repeatable read read only',
  );
}
