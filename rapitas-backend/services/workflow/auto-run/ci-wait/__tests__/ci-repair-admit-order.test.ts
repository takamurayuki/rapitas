/**
 * ci-repair-admit-order.test
 *
 * Task 1554 (Q2 answer A): red-CI repair admission runs before the theme's
 * next selection in the same tick — both when the head is empty and when the
 * head's resolution frees the slot (a CI-waiting task released) — and is no
 * longer driven from the companion step.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import {
  ThemeAutoRunScheduler,
  internal,
  resetSchedulerSingleton,
  resetAllMocks,
  mockGetThemeActiveQueueItems,
  mockQueueItemFindFirst,
  mockResolveTaskWorkflowState,
  mockSelectNextTask,
  mockTaskFindUnique,
  mockThemeAutoRunUpdateMany,
} from '../../theme-auto-run-scheduler.test-support';

const order: string[] = [];
mock.module('../ci-repair-admission', () => ({
  admitCiRepairs: async () => {
    order.push('repair');
  },
  __resetAdmissionLogForTests: () => {},
}));

beforeEach(() => {
  resetAllMocks();
  resetSchedulerSingleton();
  order.length = 0;
  mockGetThemeActiveQueueItems.mockResolvedValue([]);
  mockThemeAutoRunUpdateMany.mockResolvedValue({ count: 1 });
  mockTaskFindUnique.mockResolvedValue({ workflowStatus: 'draft' });
  mockSelectNextTask.mockImplementation(async () => {
    order.push('selection');
    return { found: true, taskId: 1531 };
  });
});

describe('CI 修正の受け入れは次の選定より先に走る', () => {
  it('先頭が空の tick: 受け入れ → 選定の順', async () => {
    await internal(ThemeAutoRunScheduler.getInstance()).advanceTheme(1, null, 'priority', 0, null);
    expect(order[0]).toBe('repair');
    expect(order).toContain('selection');
    // Driven once from the top of the tick, not again from the companion step.
    expect(order.filter((o) => o === 'repair')).toHaveLength(1);
  });

  it('CI 待ちで先頭が枠を手放した tick: 選定の直前にも受け入れが走る', async () => {
    mockQueueItemFindFirst.mockResolvedValue({
      id: 4687,
      status: 'completed',
      currentPhase: 'awaiting_ci',
      errorMessage: null,
      completedAt: new Date(),
    } as never);
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 1530,
      status: 'in-progress',
      workflowStatus: 'verify_done',
      workflowMode: null,
      parentId: null,
    });
    await internal(ThemeAutoRunScheduler.getInstance()).advanceTheme(
      1,
      1530,
      'priority',
      0,
      new Date().toISOString(),
    );
    const firstSelection = order.indexOf('selection');
    expect(firstSelection).toBeGreaterThan(0);
    expect(order[firstSelection - 1]).toBe('repair');
    expect(order.filter((o) => o === 'repair')).toHaveLength(2);
  });
});
