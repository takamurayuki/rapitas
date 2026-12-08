/**
 * blocked-task-escalation テスト
 *
 * 1回限りエスカレーション（受入基準5）: 初回は通知+concern+遷移記録を行い、
 * blocked_escalated 遷移が既にあれば通知ゼロでスキップすること、
 * awaiting_question は通知のみ（concern 化しない）ことを検証する。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type { PrismaClient } from '../../generated/prisma-postgres';

const recordTransition = mock(() => Promise.resolve());
const submitConcern = mock(() => Promise.resolve(1));
const resolveSelfDevelopmentThemeId = mock(() => Promise.resolve<number | null>(9));

const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
mock.module('../../services/workflow/transition-recorder', () => ({ recordTransition }));
mock.module('../../services/memory/concern-backlog-service', () => ({ submitConcern }));
mock.module('../../services/workflow/self-development-theme', () => ({
  resolveSelfDevelopmentThemeId,
}));

const { escalateBlockedTask, countEscalatedBlocked, reescalateIfOverdue } =
  await import('../../services/workflow/blocked-task-escalation');

const mockPrisma = {
  workflowTransition: {
    count: mock(() => Promise.resolve(0)),
    findMany: mock(() => Promise.resolve([] as unknown[])),
    findFirst: mock(() => Promise.resolve(null as { createdAt: Date } | null)),
  },
  task: { count: mock(() => Promise.resolve(0)) },
  notification: { create: mock(() => Promise.resolve({ id: 1 })) },
};
const createNotification = mockPrisma.notification.create;
const prisma = mockPrisma as unknown as InstanceType<typeof PrismaClient>;

const NOW = 1_800_000_000_000;
const task = { id: 597, title: 'テストタスク', themeId: 1 };

describe('escalateBlockedTask', () => {
  beforeEach(() => {
    mockPrisma.workflowTransition.count.mockReset().mockResolvedValue(0);
    mockPrisma.workflowTransition.findMany.mockReset().mockResolvedValue([]);
    mockPrisma.workflowTransition.findFirst.mockReset().mockResolvedValue(null);
    mockPrisma.task.count.mockReset().mockResolvedValue(0);
    mockPrisma.notification.create.mockReset().mockResolvedValue({ id: 1 });
    recordTransition.mockReset().mockResolvedValue(undefined);
    submitConcern.mockReset().mockResolvedValue(1);
    resolveSelfDevelopmentThemeId.mockReset().mockResolvedValue(9);
  });

  // NOTE: The concern this used to file ("blocked タスク #N が…滞留") was retired
  // on 2026-12-05: 88 of 99 sat open, and the task's own status already says it.
  test('初回: 通知 + blocked_escalated 遷移を記録し true（懸念は起票しない）', async () => {
    const did = await escalateBlockedTask(prisma, task, 'verify_repair_exhausted', NOW);

    expect(did).toBe(true);
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(submitConcern).not.toHaveBeenCalled();
    const rt = recordTransition.mock.calls[0][0] as {
      cause: string;
      metadata: { reason: string };
    };
    expect(rt.cause).toBe('blocked_escalated');
    expect(rt.metadata.reason).toBe('verify_repair_exhausted');
  });

  test('2回目: blocked_escalated 遷移が既にある → 通知ゼロで false', async () => {
    mockPrisma.workflowTransition.count.mockResolvedValue(1);

    const did = await escalateBlockedTask(prisma, task, 'retry_cap_exhausted', NOW);

    expect(did).toBe(false);
    expect(createNotification).not.toHaveBeenCalled();
    expect(submitConcern).not.toHaveBeenCalled();
    expect(recordTransition).not.toHaveBeenCalled();
  });

  test('repeatable: 通知済みでも通知1件と blocked_escalated 遷移を記録する（task 1797）', async () => {
    mockPrisma.workflowTransition.count.mockResolvedValue(1);

    const did = await escalateBlockedTask(
      prisma,
      task,
      'verify_no_convergence',
      NOW,
      '同じ理由が3回',
      'verify_done',
      { repeatable: true },
    );

    expect(did).toBe(true);
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect((recordTransition.mock.calls[0][0] as { cause: string }).cause).toBe(
      'blocked_escalated',
    );
  });

  test('repeatable: false は従来どおり1回限り', async () => {
    mockPrisma.workflowTransition.count.mockResolvedValue(1);

    const did = await escalateBlockedTask(
      prisma,
      task,
      'verify_no_convergence',
      NOW,
      undefined,
      null,
      { repeatable: false },
    );

    expect(did).toBe(false);
    expect(createNotification).not.toHaveBeenCalled();
  });

  test('awaiting_question: 通知のみ（人間の回答が必要 — concern 化しない）', async () => {
    const did = await escalateBlockedTask(prisma, task, 'awaiting_question', NOW);

    expect(did).toBe(true);
    expect(submitConcern).not.toHaveBeenCalled();
    const n = createNotification.mock.calls[0][0] as {
      data: { type: string; message: string };
    };
    expect(n.data.type).toBe('blocked_escalation_needs_answer');
    expect(n.data.message).toContain('回答');
    expect(recordTransition).toHaveBeenCalledTimes(1);
  });

  test('verify_no_convergence + detail: 通知 message に「どの基準が何回」を含む（task 619 受入基準5）', async () => {
    const detail =
      '受入基準1が2回の差し戻しで一度も対応されていません。タスク分割または仕様の見直しが必要です。';

    const did = await escalateBlockedTask(prisma, task, 'verify_no_convergence', NOW, detail);

    expect(did).toBe(true);
    const n = createNotification.mock.calls[0][0] as {
      data: { type: string; message: string };
    };
    expect(n.data.type).toBe('blocked_escalation');
    expect(n.data.message).toContain('受入基準1');
    expect(n.data.message).toContain('2回');
    expect(n.data.message).toContain('タスク分割または仕様の見直し');
    expect(submitConcern).not.toHaveBeenCalled();
    const rt = recordTransition.mock.calls[0][0] as { metadata: { reason: string } };
    expect(rt.metadata.reason).toBe('verify_no_convergence');
  });

  test('task 713: pr_recovery_exhausted は通知でPR作成の手動確認を促すmessageになる', async () => {
    const did = await escalateBlockedTask(prisma, task, 'pr_recovery_exhausted', NOW);

    expect(did).toBe(true);
    expect(submitConcern).not.toHaveBeenCalled();
    const n = createNotification.mock.calls[0][0] as { data: { type: string; message: string } };
    expect(n.data.type).toBe('blocked_escalation');
    expect(n.data.message).toContain('PR');
    const rt = recordTransition.mock.calls[0][0] as { metadata: { reason: string } };
    expect(rt.metadata.reason).toBe('pr_recovery_exhausted');
  });

  test('エスカレーション由来の懸念タスク自体の停滞: 通知と遷移は残し、懸念は再起票しない（連鎖抑止）', async () => {
    const chained = {
      id: 1305,
      title: '[Concern] blocked タスク #1291 が自動再試行の対象外のまま滞留',
      themeId: 1,
    };

    const did = await escalateBlockedTask(prisma, chained, 'verify_no_convergence', NOW);

    expect(did).toBe(true);
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(submitConcern).not.toHaveBeenCalled();
    expect(recordTransition).toHaveBeenCalledTimes(1);
  });

  test('detail 省略時は従来どおりの message になる（後方互換）', async () => {
    const did = await escalateBlockedTask(prisma, task, 'verify_repair_exhausted', NOW);

    expect(did).toBe(true);
    const n = createNotification.mock.calls[0][0] as { data: { message: string } };
    expect(n.data.message).toContain('検証修復の予算を使い切りました');
    expect(n.data.message).not.toContain('undefined');
  });

  test('idempotency 判定の DB 失敗時はエスカレーションしない（通知増殖より延期を優先）', async () => {
    mockPrisma.workflowTransition.count.mockRejectedValue(new Error('db down'));

    const did = await escalateBlockedTask(prisma, task, 'abandoned_old', NOW);

    expect(did).toBe(false);
    expect(createNotification).not.toHaveBeenCalled();
  });

  test('通知が失敗しても遷移は記録され true（best-effort 副作用）', async () => {
    createNotification.mockRejectedValue(new Error('notify down'));

    const did = await escalateBlockedTask(prisma, task, 'abandoned_old', NOW);

    expect(did).toBe(true);
    expect(recordTransition).toHaveBeenCalledTimes(1);
  });

  // task 770: fromStatus/toStatus に無効な 'blocked' 固定値ではなく、呼び出し元が
  // 保持している実際の workflowStatus を記録できること。
  test('workflowStatus 指定時: 遷移の fromStatus/toStatus がその値になること', async () => {
    const did = await escalateBlockedTask(
      prisma,
      task,
      'verify_repair_exhausted',
      NOW,
      undefined,
      'verify_done',
    );

    expect(did).toBe(true);
    const rt = recordTransition.mock.calls[0][0] as { fromStatus: string; toStatus: string };
    expect(rt.fromStatus).toBe('verify_done');
    expect(rt.toStatus).toBe('verify_done');
  });

  test('workflowStatus 省略時: 遷移の fromStatus/toStatus は従来どおり blocked になること（回帰防止）', async () => {
    const did = await escalateBlockedTask(prisma, task, 'verify_repair_exhausted', NOW);

    expect(did).toBe(true);
    const rt = recordTransition.mock.calls[0][0] as { fromStatus: string; toStatus: string };
    expect(rt.fromStatus).toBe('blocked');
    expect(rt.toStatus).toBe('blocked');
  });
});

describe('reescalateIfOverdue', () => {
  const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

  beforeEach(() => {
    mockPrisma.workflowTransition.findFirst.mockReset().mockResolvedValue(null);
    mockPrisma.notification.create.mockReset().mockResolvedValue({ id: 1 });
    recordTransition.mockReset().mockResolvedValue(undefined);
    submitConcern.mockReset().mockResolvedValue(1);
  });

  test('直近のエスカレーション遷移なし → false、通知/遷移とも未実施', async () => {
    const did = await reescalateIfOverdue(prisma, task, 'verify_repair_exhausted', NOW);

    expect(did).toBe(false);
    expect(createNotification).not.toHaveBeenCalled();
    expect(recordTransition).not.toHaveBeenCalled();
  });

  test('直近エスカレーションから閾値未満（3時間59分経過）→ false', async () => {
    mockPrisma.workflowTransition.findFirst.mockResolvedValue({
      createdAt: new Date(NOW - (FOUR_HOURS_MS - 60 * 1000)),
    });

    const did = await reescalateIfOverdue(prisma, task, 'verify_repair_exhausted', NOW);

    expect(did).toBe(false);
    expect(createNotification).not.toHaveBeenCalled();
    expect(recordTransition).not.toHaveBeenCalled();
  });

  test('直近エスカレーションから閾値超過（4時間1分経過）→ true、通知1回、blocked_reescalated 遷移1回、submitConcern は呼ばれない', async () => {
    mockPrisma.workflowTransition.findFirst.mockResolvedValue({
      createdAt: new Date(NOW - (FOUR_HOURS_MS + 60 * 1000)),
    });

    const did = await reescalateIfOverdue(prisma, task, 'verify_repair_exhausted', NOW);

    expect(did).toBe(true);
    expect(createNotification).toHaveBeenCalledTimes(1);
    const rt = recordTransition.mock.calls[0][0] as { cause: string; metadata: { reason: string } };
    expect(rt.cause).toBe('blocked_reescalated');
    expect(rt.metadata.reason).toBe('verify_repair_exhausted');
    expect(submitConcern).not.toHaveBeenCalled();
  });

  test('workflowTransition.findFirst が例外を投げる → false（fail-closed）', async () => {
    mockPrisma.workflowTransition.findFirst.mockRejectedValue(new Error('db down'));

    const did = await reescalateIfOverdue(prisma, task, 'abandoned_old', NOW);

    expect(did).toBe(false);
    expect(createNotification).not.toHaveBeenCalled();
  });

  // task 770: escalateBlockedTask と同じ workflowStatus 引数の契約を確認する。
  test('workflowStatus 指定時: 遷移の fromStatus/toStatus がその値になること', async () => {
    mockPrisma.workflowTransition.findFirst.mockResolvedValue({
      createdAt: new Date(NOW - (FOUR_HOURS_MS + 60 * 1000)),
    });

    const did = await reescalateIfOverdue(
      prisma,
      task,
      'verify_repair_exhausted',
      NOW,
      undefined,
      'verify_done',
    );

    expect(did).toBe(true);
    const rt = recordTransition.mock.calls[0][0] as { fromStatus: string; toStatus: string };
    expect(rt.fromStatus).toBe('verify_done');
    expect(rt.toStatus).toBe('verify_done');
  });

  test('workflowStatus 省略時: 遷移の fromStatus/toStatus は従来どおり blocked になること（回帰防止）', async () => {
    mockPrisma.workflowTransition.findFirst.mockResolvedValue({
      createdAt: new Date(NOW - (FOUR_HOURS_MS + 60 * 1000)),
    });

    const did = await reescalateIfOverdue(prisma, task, 'verify_repair_exhausted', NOW);

    expect(did).toBe(true);
    const rt = recordTransition.mock.calls[0][0] as { fromStatus: string; toStatus: string };
    expect(rt.fromStatus).toBe('blocked');
    expect(rt.toStatus).toBe('blocked');
  });
});

describe('countEscalatedBlocked', () => {
  beforeEach(() => {
    mockPrisma.workflowTransition.findMany.mockReset().mockResolvedValue([]);
    mockPrisma.task.count.mockReset().mockResolvedValue(0);
  });

  test('blocked_escalated 済みかつ現在も blocked の件数を返す', async () => {
    mockPrisma.workflowTransition.findMany.mockResolvedValue([
      { taskId: 597 },
      { taskId: 600 },
      { taskId: null },
    ]);
    mockPrisma.task.count.mockResolvedValue(2);

    const n = await countEscalatedBlocked(prisma);

    expect(n).toBe(2);
    const arg = mockPrisma.task.count.mock.calls[0][0] as {
      where: { id: { in: number[] }; status: string };
    };
    expect(arg.where.id.in).toEqual([597, 600]);
    expect(arg.where.status).toBe('blocked');
  });

  test('エスカレーション記録が無ければ 0（task.count を呼ばない）', async () => {
    const n = await countEscalatedBlocked(prisma);

    expect(n).toBe(0);
    expect(mockPrisma.task.count).not.toHaveBeenCalled();
  });
});
