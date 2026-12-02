/**
 * correctBlockedByEvidence tests: evidence-based done correction (acceptance 1 and 3) and the
 * working directory both evidence passes hand to resolveBlockedTaskEvidence.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import { resolve as resolvePath } from 'node:path';
import {
  installBlockedReconcilerMocks,
  resetBlockedReconcilerMocks,
  mockPrisma,
  recordTransition,
  automationPolicy,
  resolveBlockedTaskEvidence,
  escalateBlockedTask,
  attemptPrOnlyRecovery,
  NOW,
  blockedTask,
} from '../helpers/workflow-reconciler-blocked-mocks';

/** A real, existing directory distinct from process.cwd() (the repo root, one level up). */
const REAL_OTHER_DIR = resolvePath(process.cwd(), '..');

installBlockedReconcilerMocks();

const { correctBlockedByEvidence, escalateAbandonedBlocked, healBlockedStatusDesync } =
  await import('../../services/workflow/workflow-reconciler-blocked');
const { requeueBlockedTasks } = await import('../../services/workflow/workflow-reconciler-requeue');

beforeEach(() => {
  resetBlockedReconcilerMocks();
});

describe('correctBlockedByEvidence（受入基準1・3）', () => {
  test('an enabled but paused theme cannot trigger blocked-task recovery or retry', async () => {
    mockPrisma.themeAutoRun.findMany.mockImplementation((args: unknown) => {
      const { where } = args as { where: { status?: string } };
      return Promise.resolve(!where.status || where.status === 'paused' ? [{ themeId: 1 }] : []);
    });
    expect(await correctBlockedByEvidence(NOW)).toBe(0);
    expect(await healBlockedStatusDesync(NOW)).toBe(0);
    expect(await requeueBlockedTasks(NOW)).toBe(0);
    // Assert that NOTHING WAS CHANGED, not that nothing was read. The previous
    // assertion here was `task.findMany).not.toHaveBeenCalled()`, which stood in
    // for "no recovery happened" only as long as the no-armed-theme path did no
    // queries at all. Task 1262 added a `settleStrandedRetryDrafts` scan to that
    // path, so the proxy broke while the invariant held — the paused theme's own
    // tasks are still stopped one level deeper, where `ensureRetryDispatch`
    // returns `theme_not_running` and `settleOne` returns without counting or
    // handing off (covered by blocked-retry-handoff.test.ts, "テーマが未稼働(存在
    // する)なら計数せず待機する"). Mutations are the real invariant, so assert on
    // those and let the read count be free to change.
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
    expect(recordTransition).not.toHaveBeenCalled();
    expect(escalateBlockedTask).not.toHaveBeenCalled();
    expect(attemptPrOnlyRecovery).not.toHaveBeenCalled();
  });
  test.each(['open', 'merged'])(
    'required merge cannot complete from a local %s PR row',
    async (prState) => {
      mockPrisma.task.findMany.mockResolvedValue([blockedTask()]);
      automationPolicy.mockResolvedValue({ autoMergePR: true });
      resolveBlockedTaskEvidence.mockResolvedValue({
        isSuccess: true,
        source: 'linked_pr',
        prState,
      });
      expect(await correctBlockedByEvidence(NOW)).toBe(0);
      expect(mockPrisma.task.update).not.toHaveBeenCalled();
      expect(recordTransition).not.toHaveBeenCalled();
    },
  );
  test('unreadable automation policy cannot authorize completion', async () => {
    mockPrisma.task.findMany.mockResolvedValue([blockedTask()]);
    automationPolicy.mockRejectedValue(new Error('database unavailable'));
    resolveBlockedTaskEvidence.mockResolvedValue({ isSuccess: true, source: 'linked_pr' });
    expect(await correctBlockedByEvidence(NOW)).toBe(0);
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
  });
  test('成功証拠あり → done + workflowStatus completed へ是正し blocked_evidence_done を記録', async () => {
    mockPrisma.task.findMany.mockResolvedValue([blockedTask()]);
    resolveBlockedTaskEvidence.mockResolvedValue({
      isSuccess: true,
      source: 'linked_pr',
      prState: 'open',
    });

    const corrected = await correctBlockedByEvidence(NOW);

    expect(corrected).toBe(1);
    const tu = mockPrisma.task.update.mock.calls[0][0] as {
      data: { status: string; workflowStatus: string; completedAt: Date };
    };
    expect(tu.data.status).toBe('done');
    expect(tu.data.workflowStatus).toBe('completed');
    expect(tu.data.completedAt).toBeInstanceOf(Date);
    const rt = recordTransition.mock.calls[0][0] as { cause: string; toStatus: string };
    expect(rt.cause).toBe('blocked_evidence_done');
    expect(rt.toStatus).toBe('completed');
  });

  test('既存 completedAt がある場合はそれを尊重する', async () => {
    const existing = new Date(NOW - 2 * 60 * 60 * 1000);
    mockPrisma.task.findMany.mockResolvedValue([blockedTask({ completedAt: existing })]);
    resolveBlockedTaskEvidence.mockResolvedValue({
      isSuccess: true,
      source: 'linked_pr',
      prState: 'merged',
    });

    await correctBlockedByEvidence(NOW);

    const tu = mockPrisma.task.update.mock.calls[0][0] as { data: { completedAt: Date } };
    expect(tu.data.completedAt).toBe(existing);
  });

  test('補完: awaiting_question × 成功証拠あり → done 是正される（是正は盲目再試行ではない）', async () => {
    mockPrisma.task.findMany.mockResolvedValue([
      blockedTask({ id: 578, workflowStatus: 'awaiting_question' }),
    ]);
    resolveBlockedTaskEvidence.mockResolvedValue({
      isSuccess: true,
      source: 'scoped_pr',
      prState: 'open',
    });

    const corrected = await correctBlockedByEvidence(NOW);

    expect(corrected).toBe(1);
    const tu = mockPrisma.task.update.mock.calls[0][0] as {
      data: { status: string; workflowStatus: string };
    };
    // 質問を破壊する draft リセットではなく、done への直接確定であること
    expect(tu.data.status).toBe('done');
    expect(tu.data.workflowStatus).toBe('completed');
  });

  test('受入3: 証拠が曖昧（isSuccess=false）なら是正しない', async () => {
    mockPrisma.task.findMany.mockResolvedValue([blockedTask()]);
    resolveBlockedTaskEvidence.mockResolvedValue({
      isSuccess: false,
      source: 'none',
      prState: 'closed',
    });

    const corrected = await correctBlockedByEvidence(NOW);

    expect(corrected).toBe(0);
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
  });

  test('live 実行が居るタスクはスキップ', async () => {
    mockPrisma.task.findMany.mockResolvedValue([blockedTask()]);
    mockPrisma.agentExecution.findFirst.mockResolvedValue({ id: 1 });
    resolveBlockedTaskEvidence.mockResolvedValue({ isSuccess: true, source: 'linked_pr' });

    const corrected = await correctBlockedByEvidence(NOW);

    expect(corrected).toBe(0);
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
  });

  test('候補クエリに上限年齢（notOlderThan）が無い（古い blocked も是正対象）', async () => {
    mockPrisma.task.findMany.mockResolvedValue([]);

    await correctBlockedByEvidence(NOW);

    const where = (
      mockPrisma.task.findMany.mock.calls[0][0] as {
        where: { updatedAt: Record<string, unknown> };
      }
    ).where;
    expect(where.updatedAt.lt).toBeInstanceOf(Date);
    expect(where.updatedAt.gt).toBeUndefined();
  });
});

describe('resolveBlockedTaskEvidence への cwd 配線（task873/948, ライブ再検証の両パス一致）', () => {
  test('correctBlockedByEvidence は task.workingDirectory を優先して cwd を渡す', async () => {
    mockPrisma.task.findMany.mockResolvedValue([
      blockedTask({ workingDirectory: REAL_OTHER_DIR, theme: { workingDirectory: process.cwd() } }),
    ]);
    resolveBlockedTaskEvidence.mockResolvedValue({ isSuccess: false, source: 'none' });

    await correctBlockedByEvidence(NOW);

    expect(resolveBlockedTaskEvidence).toHaveBeenCalledWith(expect.anything(), 595, REAL_OTHER_DIR);
  });

  test('escalateAbandonedBlocked も同一の cwd を渡す（両パスの判定が食い違わないこと）', async () => {
    mockPrisma.task.findMany.mockResolvedValue([
      blockedTask({ workingDirectory: REAL_OTHER_DIR, theme: { workingDirectory: process.cwd() } }),
    ]);
    resolveBlockedTaskEvidence.mockResolvedValue({ isSuccess: false, source: 'none' });

    await escalateAbandonedBlocked(NOW);

    expect(resolveBlockedTaskEvidence).toHaveBeenCalledWith(expect.anything(), 595, REAL_OTHER_DIR);
  });

  test('task.workingDirectory が存在しないディレクトリなら theme.workingDirectory へフォールバックする', async () => {
    mockPrisma.task.findMany.mockResolvedValue([
      blockedTask({
        workingDirectory: 'C:/definitely/does/not/exist/rapitas-task-dir',
        theme: { workingDirectory: REAL_OTHER_DIR },
      }),
    ]);
    resolveBlockedTaskEvidence.mockResolvedValue({ isSuccess: false, source: 'none' });

    await correctBlockedByEvidence(NOW);

    expect(resolveBlockedTaskEvidence).toHaveBeenCalledWith(expect.anything(), 595, REAL_OTHER_DIR);
  });

  test('workingDirectory/theme.workingDirectory が無ければ process.cwd() にフォールバックする', async () => {
    mockPrisma.task.findMany.mockResolvedValue([
      blockedTask({ workingDirectory: null, theme: null }),
    ]);
    resolveBlockedTaskEvidence.mockResolvedValue({ isSuccess: false, source: 'none' });

    await correctBlockedByEvidence(NOW);

    expect(resolveBlockedTaskEvidence).toHaveBeenCalledWith(expect.anything(), 595, process.cwd());
  });
});
