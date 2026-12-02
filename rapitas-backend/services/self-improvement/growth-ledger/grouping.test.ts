/**
 * grouping.test
 *
 * Per-task transition grouping of the growth ledger, and the identity of the
 * public API between the legacy module path and the split directory.
 */
import { describe, it, expect } from 'bun:test';
import * as legacy from '../growth-ledger-metrics';
import * as split from './index';
import { groupTaskEvents } from './compute';
import type { GrowthTransitionRow } from './types';

const NOW = new Date('2026-08-07T00:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

/** Timestamp `daysAgo` days before NOW (negative = future). */
function at(daysAgo: number): Date {
  return new Date(NOW.getTime() - daysAgo * DAY_MS);
}

/** Shorthand transition row for taskId at `daysAgo`, with overrides. */
function trow(
  taskId: number,
  daysAgo: number,
  over: Partial<GrowthTransitionRow> = {},
): GrowthTransitionRow {
  return {
    taskId,
    fromStatus: null,
    toStatus: null,
    actor: 'system',
    cause: null,
    metadata: null,
    createdAt: at(daysAgo),
    ...over,
  };
}

describe('groupTaskEvents', () => {
  it('aggregates saves, bounces, user actor, repairs and completion per task', () => {
    const rows = [
      trow(1, 10, { cause: 'file_saved:research' }),
      trow(1, 9.5, { cause: 'research_critic_failed' }),
      trow(1, 9, { cause: 'file_saved:research' }),
      trow(1, 8, { cause: 'file_saved:plan' }),
      trow(1, 5, { cause: 'verify_repair' }),
      trow(1, 4, { cause: 'verify_repair' }),
      trow(1, 3, { cause: 'ci_repair' }),
      trow(1, 2, { actor: 'user', cause: 'manual_plan_approved' }),
      trow(1, 1, { toStatus: 'completed', cause: 'file_saved:verify' }),
      trow(2, 6, { cause: 'file_saved:research' }),
    ];
    const events = groupTaskEvents(rows);
    expect(events).toHaveLength(2);

    const t1 = events.find((e) => e.taskId === 1)!;
    expect(t1.completedAt).toEqual(at(1));
    expect(t1.hadUserActor).toBe(true);
    expect(t1.verifyRepairCount).toBe(2);
    expect(t1.ciRepairCount).toBe(1);
    expect(t1.researchSavedAt).toEqual(at(10)); // first save wins
    expect(t1.researchBounced).toBe(true);
    expect(t1.planSavedAt).toEqual(at(8));
    expect(t1.planBounced).toBe(false);

    const t2 = events.find((e) => e.taskId === 2)!;
    expect(t2.completedAt).toBeNull();
    expect(t2.hadUserActor).toBe(false);
    expect(t2.researchSavedAt).toEqual(at(6));
    expect(t2.researchBounced).toBe(false);
  });

  it('keeps the earliest completion when a task completes twice', () => {
    const rows = [trow(1, 1, { toStatus: 'completed' }), trow(1, 5, { toStatus: 'completed' })];
    const t1 = groupTaskEvents(rows)[0]!;
    expect(t1.completedAt).toEqual(at(5));
  });

  // #1303: production saves arrive through the epilogue's harvest, which
  // records `phase_completed:<role>`, not `file_saved:<type>`. Counting only
  // the latter left criticFirstPass at total 0 for weeks of real work.
  it('counts harvested research/plan (phase_completed:researcher/planner) as saves', () => {
    const rows = [
      trow(1, 9, { cause: 'phase_completed:researcher' }),
      trow(1, 8, { cause: 'phase_completed:planner' }),
      trow(1, 7, { cause: 'phase_completed:implementer' }),
    ];
    const t1 = groupTaskEvents(rows)[0]!;
    expect(t1.researchSavedAt).toEqual(at(9));
    expect(t1.planSavedAt).toEqual(at(8));
  });

  it('flags plan bounces via failed and exhausted causes', () => {
    const rows = [
      trow(1, 2, { cause: 'plan_critic_failed' }),
      trow(2, 2, { cause: 'plan_critic_exhausted' }),
    ];
    const events = groupTaskEvents(rows);
    expect(events.find((e) => e.taskId === 1)!.planBounced).toBe(true);
    expect(events.find((e) => e.taskId === 2)!.planBounced).toBe(true);
  });
});

describe('growth-ledger public API', () => {
  it('re-exports the same functions from the legacy path and the split barrel', () => {
    expect(legacy.groupTaskEvents).toBe(split.groupTaskEvents);
    expect(legacy.computeGrowthLedger).toBe(split.computeGrowthLedger);
    expect(legacy.computeGrowthLedgerMetrics).toBe(split.computeGrowthLedgerMetrics);
  });
});
