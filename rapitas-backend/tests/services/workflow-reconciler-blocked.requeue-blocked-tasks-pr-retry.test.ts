/**
 * requeueBlockedTasks tests: the lightweight PR-only retry and its recovery cap.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import { MAX_PR_RECOVERY_ATTEMPTS } from '../../services/workflow/blocked-task-policy';
import {
  installBlockedReconcilerMocks,
  resetBlockedReconcilerMocks,
  mockPrisma,
  recordTransition,
  attemptPrOnlyRecovery,
  prFailureRows,
  NOW,
} from '../helpers/workflow-reconciler-blocked-mocks';

installBlockedReconcilerMocks();

const { requeueBlockedTasks } = await import('../../services/workflow/workflow-reconciler-requeue');

beforeEach(() => {
  resetBlockedReconcilerMocks();
});

describe('requeueBlockedTasks 回帰（受入基準2・4）', () => {
  test("task 673/681: 軽量PR再試行が'held'を返したら、workflowStatus:draft を伴うフルリセットをせずに retried が1になる", async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 673, workflowStatus: 'verify_done' }]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      if (where.cause === 'verify_pr_not_created') return Promise.resolve(1);
      return Promise.resolve(0);
    });
    attemptPrOnlyRecovery.mockResolvedValue('held');

    const retried = await requeueBlockedTasks(NOW);

    expect(retried).toBe(1);
    expect(attemptPrOnlyRecovery).toHaveBeenCalledTimes(1);
    expect(attemptPrOnlyRecovery).toHaveBeenCalledWith(673);
    // 軽量リトライが成功した場合、フルリセット（task.update への workflowStatus:draft 書き込み）は行われない
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
  });

  test("task 673/681: 軽量PR再試行が'completed'を返しても、workflowStatus:draft を伴うフルリセットをせずに retried が1になる", async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 673, workflowStatus: 'verify_done' }]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      if (where.cause === 'verify_pr_not_created') return Promise.resolve(1);
      return Promise.resolve(0);
    });
    attemptPrOnlyRecovery.mockResolvedValue('completed');

    const retried = await requeueBlockedTasks(NOW);

    expect(retried).toBe(1);
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
  });

  test("task 673/681: 軽量PR再試行が'failed'を返したら、PR_RETRY_LIGHTWEIGHT_CAUSE記録後に既存の盲目フルリセットへフォールスルーする", async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 673, workflowStatus: 'verify_done' }]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      if (where.cause === 'verify_pr_not_created') return Promise.resolve(1);
      return Promise.resolve(0);
    });
    attemptPrOnlyRecovery.mockResolvedValue('failed');

    const retried = await requeueBlockedTasks(NOW);

    expect(attemptPrOnlyRecovery).toHaveBeenCalledTimes(1);
    // 軽量リトライ失敗後、既存の盲目フルリセット（blocked_auto_retry/draft）に到達する
    expect(retried).toBe(1);
    const tu = mockPrisma.task.update.mock.calls[0][0] as {
      data: { status: string; workflowStatus: string };
    };
    expect(tu.data.status).toBe('todo');
    expect(tu.data.workflowStatus).toBe('draft');
    const rt = recordTransition.mock.calls[0][0] as { cause: string };
    expect(rt.cause).toBe('blocked_auto_retry');
  });

  test("task 895（2nd repair round）: 軽量PR再試行が'declined_stopped'を返したら、既存の盲目フルリセットへは絶対にフォールスルーしない（停止後の再ディスパッチ禁止）", async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 673, workflowStatus: 'verify_done' }]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      if (where.cause === 'verify_pr_not_created') return Promise.resolve(1);
      return Promise.resolve(0);
    });
    attemptPrOnlyRecovery.mockResolvedValue('declined_stopped');

    const retried = await requeueBlockedTasks(NOW);

    expect(attemptPrOnlyRecovery).toHaveBeenCalledTimes(1);
    // 'declined_stopped' は「失敗」ではなく「停止中につき触るな」— retriedに数えず、
    // task.update（フルリセットの todo/draft 書き込み）も一切呼ばれてはならない。
    expect(retried).toBe(0);
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
    expect(recordTransition).not.toHaveBeenCalled();
  });

  test("task 895（2nd repair round）: 軽量PR再試行が'cas_lost'を返したら、既存の盲目フルリセットへは絶対にフォールスルーしない（別経路が既に動かした行を上書きしない）", async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 673, workflowStatus: 'verify_done' }]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      if (where.cause === 'verify_pr_not_created') return Promise.resolve(1);
      return Promise.resolve(0);
    });
    attemptPrOnlyRecovery.mockResolvedValue('cas_lost');

    const retried = await requeueBlockedTasks(NOW);

    expect(attemptPrOnlyRecovery).toHaveBeenCalledTimes(1);
    expect(retried).toBe(0);
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
    expect(recordTransition).not.toHaveBeenCalled();
  });

  test('task 673/681: 既に軽量リトライ試行済み（verify_pr_retry_lightweight あり）のタスクは軽量リトライを再試行しない', async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 673, workflowStatus: 'verify_done' }]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      if (where.cause === 'verify_pr_not_created') return Promise.resolve(1);
      if (where.cause === 'verify_pr_retry_lightweight') return Promise.resolve(1);
      return Promise.resolve(0);
    });

    await requeueBlockedTasks(NOW);

    expect(attemptPrOnlyRecovery).not.toHaveBeenCalled();
  });

  test('task 713: verify_pr_not_created が MAX_PR_RECOVERY_ATTEMPTS(累計・無期限)に達したタスクは軽量リトライもフルリセットも試行しない', async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 705, workflowStatus: 'verify_done' }]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      // 累計(lastRetryによる期間フィルタなし)でMAX_PR_RECOVERY_ATTEMPTSに到達
      if (where.cause === 'verify_pr_not_created') return Promise.resolve(MAX_PR_RECOVERY_ATTEMPTS);
      return Promise.resolve(0);
    });

    const retried = await requeueBlockedTasks(NOW);

    expect(retried).toBe(0);
    expect(attemptPrOnlyRecovery).not.toHaveBeenCalled();
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
  });

  test('task 713: verify_pr_not_created が上限未満なら従来どおり軽量リトライを試行する', async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 705, workflowStatus: 'verify_done' }]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      if (where.cause === 'verify_pr_not_created') {
        return Promise.resolve(MAX_PR_RECOVERY_ATTEMPTS - 1);
      }
      return Promise.resolve(0);
    });
    attemptPrOnlyRecovery.mockResolvedValue('held');

    const retried = await requeueBlockedTasks(NOW);

    expect(attemptPrOnlyRecovery).toHaveBeenCalledTimes(1);
    expect(retried).toBe(1);
  });

  test('task 673/681（プレモーテム3）: フルリセット予算(MAX_BLOCKED_RETRY)を使い切っていても軽量リトライは試行される', async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 673, workflowStatus: 'verify_done' }]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      if (where.cause === 'blocked_auto_retry') return Promise.resolve(2); // MAX_BLOCKED_RETRY到達済み
      if (where.cause === 'verify_pr_not_created') return Promise.resolve(1);
      return Promise.resolve(0);
    });
    attemptPrOnlyRecovery.mockResolvedValue('held');

    const retried = await requeueBlockedTasks(NOW);

    expect(attemptPrOnlyRecovery).toHaveBeenCalledTimes(1);
    expect(retried).toBe(1);
  });
});

describe('同じ理由の PR 未作成はくり返さない（task 1862）', () => {
  const NOT_CREATED = 'verify_pr_not_created';
  const LIGHT = 'verify_pr_retry_lightweight';
  const arm = (counts: Record<string, number>) => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 1654, workflowStatus: 'verify_done' }]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) =>
      Promise.resolve(counts[(args as { where: { cause: string } }).where.cause] ?? 0),
    );
  };
  const untouched = () => {
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
    expect(recordTransition).not.toHaveBeenCalled();
  };

  test('same reason skips retry and full reset', async () => {
    arm({ [NOT_CREATED]: 1 });
    mockPrisma.workflowTransition.findMany.mockResolvedValue(
      prFailureRows([NOT_CREATED, 'task_retried', NOT_CREATED]),
    );

    expect(await requeueBlockedTasks(NOW)).toBe(0);
    expect(attemptPrOnlyRecovery).not.toHaveBeenCalled();
    untouched();
  });

  test('a lightweight retry that fails the same way never falls back to a full reset', async () => {
    arm({ [NOT_CREATED]: 1 });
    // The retry itself writes the lightweight row, so it appears only after the call.
    mockPrisma.workflowTransition.findMany.mockImplementation(() =>
      Promise.resolve(
        prFailureRows(
          attemptPrOnlyRecovery.mock.calls.length > 0 ? [NOT_CREATED, LIGHT] : [NOT_CREATED],
        ),
      ),
    );

    expect(await requeueBlockedTasks(NOW)).toBe(0);
    expect(attemptPrOnlyRecovery).toHaveBeenCalledTimes(1);
    untouched();
  });

  test('two writers of one attempt still get their one lightweight retry', async () => {
    arm({ [NOT_CREATED]: 2 });
    mockPrisma.workflowTransition.findMany.mockResolvedValue(
      prFailureRows([NOT_CREATED, NOT_CREATED]),
    );
    attemptPrOnlyRecovery.mockResolvedValue('held');

    expect(await requeueBlockedTasks(NOW)).toBe(1);
    expect(attemptPrOnlyRecovery).toHaveBeenCalledTimes(1);
  });

  test('an unreadable history leaves the task untouched', async () => {
    arm({ [NOT_CREATED]: 1 });
    mockPrisma.workflowTransition.findMany.mockRejectedValue(new Error('db down'));

    expect(await requeueBlockedTasks(NOW)).toBe(0);
    expect(attemptPrOnlyRecovery).not.toHaveBeenCalled();
    untouched();
  });
});
