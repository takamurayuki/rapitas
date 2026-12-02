/**
 * completion-count.test
 *
 * Runs the same WorkflowTransition rows through the three completion aggregates
 * (loop, retro KPI, growth ledger) so their completion definition cannot drift.
 * Deliberately imports only the three metric modules, so the cases fail on the
 * counting itself against code that lacks the shared predicate.
 */
import { describe, it, expect, mock } from 'bun:test';

interface Row {
  taskId: number;
  fromStatus: string | null;
  toStatus: string | null;
  actor: string;
  cause: string | null;
  metadata: string | null;
  createdAt: Date;
}

let rows: Row[] = [];

mock.module('../../../config/database', () => ({
  prisma: {
    workflowTransition: {
      // Returns only the selected columns: a `select` missing fromStatus must fail here.
      findMany: async ({ select }: { select: Record<string, boolean> }) =>
        rows.map((r) =>
          Object.fromEntries(Object.keys(select).map((key) => [key, r[key as keyof Row]])),
        ),
    },
    agentExecution: { findMany: async () => [] },
    knowledgeEntry: { findMany: async () => [] },
  },
  ensureDatabaseConnection: async () => {},
}));

const { computeLoopMetrics } = await import('../loop-metrics');
const { computeRetroKpiMetrics } = await import('../retro-kpi-metrics');
const { computeGrowthLedgerMetrics } = await import('../growth-ledger-metrics');

const NOW = new Date('2026-12-01T00:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

/** A row arriving at `completed`, `daysAgo` days before NOW. */
function completedRow(
  taskId: number,
  daysAgo: number,
  fromStatus: string | null,
  cause: string | null,
): Row {
  return {
    taskId,
    fromStatus,
    toStatus: 'completed',
    actor: 'system',
    cause,
    metadata: null,
    createdAt: new Date(NOW.getTime() - daysAgo * DAY_MS),
  };
}

/** Completion counts per window (newest first) as each aggregate reports them. */
async function countCompletions(windowDays = 7) {
  const opts = { now: NOW, windowDays, windowCount: 2 };
  const loop = await computeLoopMetrics(opts);
  const retro = await computeRetroKpiMetrics(opts);
  const growth = await computeGrowthLedgerMetrics(opts);
  return {
    loop: loop.windows.map((w) => w.counts.completed),
    retro: retro.windows.map((w) => w.repairRate.completedTasks),
    growth: growth.windows.map((w) => w.autonomy.completed),
  };
}

describe('completion counting across loop / retro KPI / growth ledger', () => {
  it('does not count recorded completed→completed hold rows', async () => {
    rows = [
      completedRow(1, 1, 'completed', 'auto_merge_blocked'),
      completedRow(2, 1, 'completed', 'auto_merge_conflict_filed'),
      completedRow(3, 1, 'completed', 'auto_merge_exhausted'),
    ];
    const counts = await countCompletions();
    expect(counts.retro).toEqual([0, 0]);
    expect(counts.growth).toEqual([0, 0]);
    expect(counts.loop).toEqual([0, 0]);
  });

  it('counts completed→completed auto_merged and pr_ci_completed rows', async () => {
    rows = [
      completedRow(1, 1, 'completed', 'auto_merged'),
      completedRow(2, 1, 'completed', 'pr_ci_completed'),
    ];
    const counts = await countCompletions();
    expect(counts.loop).toEqual([2, 0]);
    expect(counts.retro).toEqual([2, 0]);
    expect(counts.growth).toEqual([2, 0]);
  });

  it('dates a task by its real completion, not by an earlier hold row', async () => {
    rows = [
      completedRow(1, 5, 'completed', 'auto_merge_blocked'),
      completedRow(1, 1, 'verify_done', 'auto_merge_recovered'),
    ];
    const counts = await countCompletions(3);
    expect(counts.retro).toEqual([1, 0]);
    expect(counts.growth).toEqual([1, 0]);
  });

  it('counts a completion row whose fromStatus is null', async () => {
    rows = [completedRow(1, 1, null, null)];
    const counts = await countCompletions();
    expect(counts.loop).toEqual([1, 0]);
    expect(counts.retro).toEqual([1, 0]);
    expect(counts.growth).toEqual([1, 0]);
  });
});
