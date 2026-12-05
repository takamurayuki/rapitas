/**
 * durable-blocked-write テスト
 *
 * writeBlockedStatusDurable が「status=blocked の書き込み失敗を握りつぶさない」ことを検証する。
 * 失敗を `.catch(() => {})` で握りつぶすと、ループを止めるはずの終端書き込みが
 * 実際には行われないまま次のポーリングで再度ループに入ってしまう
 * （plan-replan / CI-repair バウンス等で過去に複数日スピンした実障害の再発防止）。
 * 1回目失敗→リトライ成功、両方失敗→Notification発火、の各経路を確認する。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const updateMock = mock(() => Promise.resolve({}));
const previousRevision = new Date(Date.now() + 60_000);
const findUniqueMock = mock(() => Promise.resolve({ updatedAt: previousRevision }));
const transitionCreateMock = mock(async (_args: unknown) => ({}));
const mockPrisma = {
  task: {
    update: updateMock,
    findUnique: findUniqueMock,
  },
  workflowTransition: { create: transitionCreateMock, findFirst: mock(async () => null) },
  // The reason path runs inside a transaction; this fake hands the same client in as `tx`.
  $transaction: mock(async (fn: (tx: unknown) => Promise<unknown>) => fn(mockPrisma)),
};

mock.module('../../config/database', () => ({
  prisma: mockPrisma,
}));

const createNotificationMock = mock(() => Promise.resolve({}));
mock.module('../communication/notification-service', () => ({
  createNotification: createNotificationMock,
}));

const { writeBlockedStatusDurable } = await import('./durable-blocked-write');

function noopLog() {
  return { warn: mock(() => {}), error: mock(() => {}) };
}

describe('writeBlockedStatusDurable', () => {
  beforeEach(() => {
    findUniqueMock.mockReset().mockResolvedValue({ updatedAt: previousRevision });
    updateMock.mockClear();
    updateMock.mockReset();
    createNotificationMock.mockClear();
    createNotificationMock.mockReset();
    createNotificationMock.mockResolvedValue({});
    transitionCreateMock.mockReset().mockResolvedValue({});
    mockPrisma.$transaction.mockClear();
  });

  test('1回目の書き込みが成功すれば true を返し、リトライもしないこと', async () => {
    updateMock.mockResolvedValueOnce({});

    const log = noopLog();
    const result = await writeBlockedStatusDurable({
      taskId: 1,
      log,
      source: 'TestCaller',
      notification: { title: 't', message: 'm' },
    });

    expect(result).toBe(true);
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
    expect(createNotificationMock).not.toHaveBeenCalled();
  });

  test('1回目失敗・2回目成功なら true を返し、Notificationは発火しないこと', async () => {
    updateMock.mockRejectedValueOnce(new Error('db error')).mockResolvedValueOnce({});

    const log = noopLog();
    const result = await writeBlockedStatusDurable({
      taskId: 2,
      log,
      source: 'TestCaller',
      notification: { title: 't', message: 'm' },
    });

    expect(result).toBe(true);
    expect(updateMock).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(createNotificationMock).not.toHaveBeenCalled();
  });

  test('2回とも失敗なら false を返し、errorログとNotificationが発火すること', async () => {
    updateMock
      .mockRejectedValueOnce(new Error('fail 1'))
      .mockRejectedValueOnce(new Error('fail 2'));

    const log = noopLog();
    const result = await writeBlockedStatusDurable({
      taskId: 3,
      log,
      source: 'WorkflowOrchestrator',
      notification: { title: 'ブロック処理の書き込みに失敗', message: 'タスク #3 が2回失敗' },
    });

    expect(result).toBe(false);
    expect(updateMock).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledTimes(1);

    // Notification is fired via a fire-and-forget dynamic import — flush microtasks.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(createNotificationMock).toHaveBeenCalledTimes(1);
    const [params] = createNotificationMock.mock.calls[0] as [Record<string, unknown>];
    expect(params).toMatchObject({
      type: 'system',
      title: 'ブロック処理の書き込みに失敗',
      link: '/tasks?taskId=3',
      metadata: { taskId: 3, reason: 'block_write_failed', source: 'WorkflowOrchestrator' },
    });
  });

  test('taskId が where 句に正しく渡ること', async () => {
    updateMock.mockResolvedValueOnce({});

    await writeBlockedStatusDurable({
      taskId: 999,
      log: noopLog(),
      source: 'TestCaller',
      notification: { title: 't', message: 'm' },
    });

    const [callArgs] = updateMock.mock.calls[0] as [
      { where: { id: number }; data: { status: string } },
    ];
    expect(callArgs.where).toEqual({ id: 999, updatedAt: previousRevision });
    expect((callArgs.data as { updatedAt: Date }).updatedAt.getTime()).toBe(
      previousRevision.getTime() + 1,
    );
    expect(callArgs.data.status).toBe('blocked');
  });

  test('reason を渡すとトランザクション内でブロックと理由の行が書かれること', async () => {
    updateMock.mockResolvedValueOnce({});
    const result = await writeBlockedStatusDurable({
      taskId: 4,
      log: noopLog(),
      source: 'TestCaller',
      notification: { title: 't', message: 'm' },
      reason: {
        cause: 'some_check_failed',
        reason: 'check X failed',
        actor: 'system',
        source: 'x',
      },
    });
    expect(result).toBe(true);
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(transitionCreateMock).toHaveBeenCalledTimes(1);
    const [args] = transitionCreateMock.mock.calls[0] as [
      { data: { cause: string; metadata: string } },
    ];
    expect(args.data.cause).toBe('some_check_failed');
    expect(JSON.parse(args.data.metadata)).toMatchObject({
      reason: 'check X failed',
      taskStatusTo: 'blocked',
    });
  });

  test('理由の行が2回とも書けなければ false を返し、通知に cause が入ること', async () => {
    updateMock.mockResolvedValue({});
    transitionCreateMock.mockRejectedValue(new Error('insert failed'));
    const log = noopLog();
    const result = await writeBlockedStatusDurable({
      taskId: 5,
      log,
      source: 'TestCaller',
      notification: { title: 't', message: 'm' },
      reason: {
        cause: 'some_check_failed',
        reason: 'check X failed',
        actor: 'system',
        source: 'x',
      },
    });
    expect(result).toBe(false);
    // Two atomic attempts, then the best-effort failure row and its one retry.
    expect(transitionCreateMock).toHaveBeenCalledTimes(4);
    expect(log.error.mock.calls[0][0]).toMatchObject({ taskId: 5, cause: 'some_check_failed' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const [params] = createNotificationMock.mock.calls[0] as [Record<string, unknown>];
    expect(params.metadata).toMatchObject({ taskId: 5, cause: 'some_check_failed' });
  });

  test.each([
    ['records one row without taskStatusTo', undefined, 1],
    ['adds no row when the cause is already recorded', 'some_check_failed', 0],
  ])('when both hold attempts fail it %s', async (_label, alreadyRecordedCause, rows) => {
    updateMock.mockRejectedValue(new Error('update failed'));
    await writeBlockedStatusDurable({
      taskId: 7,
      log: noopLog(),
      source: 'TestCaller',
      notification: { title: 't', message: 'm' },
      reason: {
        cause: 'some_check_failed',
        reason: 'check X failed',
        actor: 'system',
        source: 'x',
        alreadyRecordedCause,
      },
    });
    expect(transitionCreateMock).toHaveBeenCalledTimes(rows);
    if (!rows) return;
    const [args] = transitionCreateMock.mock.calls[0] as [{ data: { metadata: string } }];
    const metadata = JSON.parse(args.data.metadata);
    expect(metadata).toMatchObject({ reason: 'check X failed', blockWriteFailed: true });
    expect(metadata).not.toHaveProperty('taskStatusTo');
  });

  test('reason を省略すると従来どおり行を書かずトランザクションも使わないこと', async () => {
    updateMock.mockResolvedValueOnce({});
    await writeBlockedStatusDurable({
      taskId: 6,
      log: noopLog(),
      source: 'TestCaller',
      notification: { title: 't', message: 'm' },
    });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(transitionCreateMock).not.toHaveBeenCalled();
  });
});
