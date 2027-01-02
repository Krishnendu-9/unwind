import type { PoolClient } from 'pg';
import { loadTableFacts } from './catalog.js';
import { assertSeen, exists } from './loader/access.js';
import { loadCopies } from './loader/copies.js';
import { ActionNotFoundError, type ReadLimits } from './loader/limits.js';
import {
  areRefusalsMissing,
  loadActions,
  loadChanges,
  loadErasures,
  loadEvents,
  loadLaterChanges,
  loadRefusals,
  loadUndoHistory,
  matchCaptureFormats,
} from './loader/log-entries.js';
import { lookUp, RowStore } from './loader/rows.js';
import { foldChanges } from './planner/fold.js';
import { neededProbes } from './planner/plan.js';
import { probeKey, type History, type Snapshot } from './planner/snapshot.js';
import { listApprovedRules } from './rules.js';

/**
 * Reads everything the planner needs to decide about one action. All of the planner's database
 * reads are in this file, the folder loader and catalog.ts. The caller provides the transaction.
 */
export async function loadSnapshot(
  tx: PoolClient,
  actionId: number,
  limits: ReadLimits = {},
): Promise<Snapshot> {
  await matchCaptureFormats(tx);
  const action = (await loadActions(tx, [actionId]))[actionId];
  if (!action || !(await exists(tx, actionId, limits))) {
    throw new ActionNotFoundError(actionId);
  }
  const changes = await loadChanges(tx, actionId, limits);
  const rules = await listApprovedRules(tx);
  const tables = await loadTableFacts(tx, [
    ...new Set([
      ...changes.map(({ table }) => table),
      ...rules.flatMap(({ table, sourceTable }) => [table, sourceTable ?? table]),
    ]),
  ]);

  const rows = new RowStore(tx, tables);
  const folded = foldChanges(changes);
  const ownRows = folded.flatMap(({ table, pk, currentPk }) => [
    { table, pk },
    { table, pk: currentPk },
  ]);
  await rows.load(ownRows);
  const copies = await loadCopies(tx, actionId, changes, rules, rows, limits);

  const laterChanges = await loadLaterChanges(
    tx,
    actionId,
    changes[0]?.id ?? 0,
    [...ownRows, ...copies.map(({ source }) => source)],
    limits,
  );
  const involved = new Set([...changes, ...copies].map(({ table }) => table));
  const history: History = {
    action,
    changes,
    laterChanges,
    laterActions: await loadActions(
      tx,
      [...new Set(laterChanges.map((change) => change.actionId))],
      limits,
    ),
    currentRows: rows.found,
    copies,
    tables,
    rules,
    events: await loadEvents(tx, actionId, [...involved]),
    erasures: await loadErasures(tx, actionId),
    refusals: await loadRefusals(tx, actionId, ownRows),
    refusalsMissing: await areRefusalsMissing(tx, actionId),
    undone: await loadUndoHistory(tx, actionId),
  };
  const probes = neededProbes(history);
  const matches = await lookUp(tx, probes, tables);
  // That a row which another one points at exists is no secret: the other one has its key.
  assertSeen(
    probes
      .filter((probe) => probe.children && (matches[probeKey(probe)] ?? []).length > 0)
      .map(({ table }) => table),
    limits,
  );
  return { ...history, matches };
}
