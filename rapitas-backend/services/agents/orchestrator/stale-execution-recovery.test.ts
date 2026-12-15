/**
 * stale-execution-recovery ユニットテスト
 *
 * recoverStaleExecutions() の stale 実行の検出・interrupted 化と関連 session/task の
 * 巻き戻し、通知作成、getInterruptedExecutions() を検証する。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import {
  getInterruptedExecutions,
  makeCtx,
  makeMockPrisma,
  makeStaleExecution,
  pruneStaleWorktreePointersMock,
  reconcileOrphanedBlockedSessionsMock,
  recoverStaleExecutions,
  resetRecoveryMocks,
} from './stale-execution-recovery.test-support';

beforeEach(resetRecoveryMocks);

describe('recoverStaleExecutions() — stale なし', () => {
  test('stale 実行が0件でも reconcile/prune は必ず実行され、結果に反映される', async () => {
    reconcileOrphanedBlockedSessionsMock.mockImplementation(async () => ({
      reconciledSessionIds: [7, 8],
    }));
    pruneStaleWorktreePointersMock.mockImplementation(async () => 2);
    const prisma = makeMockPrisma();
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(result).toEqual({
      recoveredExecutions: 0,
      updatedTasks: 0,
      updatedSessions: 0,
      interruptedExecutionIds: [],
      reconciledBlockedSessions: 2,
      prunedWorktreePointers: 2,
    });
    expect(reconcileOrphanedBlockedSessionsMock).toHaveBeenCalledTimes(1);
    // NOTE: stale execution が無い経路では reconcile の結果セットだけが渡される
    expect(pruneStaleWorktreePointersMock).toHaveBeenCalledWith(ctx, new Set([7, 8]));
    expect(prisma.agentExecution.update).not.toHaveBeenCalled();
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });

  test('activeExecutions に含まれる executionId は notIn として問い合わせに渡る', async () => {
    const prisma = makeMockPrisma();
    const ctx = makeCtx(prisma);
    ctx.activeExecutions.set(999, {
      executionId: 999,
      sessionId: 1,
      agentId: 'a',
      taskId: 1,
      status: 'running',
      startedAt: new Date(),
      output: '',
    });

    await recoverStaleExecutions(ctx);

    const queryArg = prisma.agentExecution.findMany.mock.calls[0][0] as {
      where: { id: { notIn: number[] } };
    };
    expect(queryArg.where.id.notIn).toEqual([999]);
  });

  test('起動時判定は heartbeat 基準 + null フォールバックで、起動後開始の行はどちらの条件にも該当しない', async () => {
    const prisma = makeMockPrisma();
    const ctx = makeCtx(prisma);

    await recoverStaleExecutions(ctx);

    const queryArg = prisma.agentExecution.findMany.mock.calls[0][0] as {
      where: { OR: Array<Record<string, unknown>> };
    };
    // heartbeatAt >= serverStartedAt の行（起動後に生きたプロセスが beat した行）は
    // 両 OR 条件に不該当 = 是正対象外であることを where 形で固定する
    expect(queryArg.where.OR).toEqual([
      { heartbeatAt: { lt: ctx.serverStartedAt } },
      { heartbeatAt: null, createdAt: { lt: ctx.serverStartedAt } },
    ]);
  });
});

describe('recoverStaleExecutions() — stale 実行あり', () => {
  test('各 stale 実行を interrupted 化し、session/task を巻き戻し、通知を作成する', async () => {
    const exec1 = makeStaleExecution({ id: 1, sessionId: 100 });
    const exec2 = makeStaleExecution({
      id: 2,
      sessionId: 200,
      session: { config: { task: { id: 2000, title: 't2', status: 'in-progress' } } },
    });
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => [exec1, exec2]),
        update: mock(async () => ({})),
        count: mock(async () => 0),
      },
      task: {
        findUnique: mock(async ({ where }: { where: { id: number } }) => {
          if (where.id === 1000) return { id: 1000, status: 'in-progress' };
          if (where.id === 2000) return { id: 2000, status: 'in-progress' };
          return null;
        }),
        update: mock(async () => ({})),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(result.recoveredExecutions).toBe(2);
    expect(result.interruptedExecutionIds).toEqual([1, 2]);
    expect(result.updatedSessions).toBe(2);
    expect(result.updatedTasks).toBe(2);

    expect(prisma.agentExecution.update).toHaveBeenCalledTimes(2);
    expect(prisma.agentExecution.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1 },
        data: expect.objectContaining({ status: 'interrupted' }),
      }),
    );

    expect(prisma.agentSession.update).toHaveBeenCalledTimes(2);
    expect(prisma.task.updateMany).toHaveBeenCalledTimes(2);
    // task 881: the revert is a compare-and-swap on executionGenerationId
    // (undefined here — the stub findUnique rows carry no generation column).
    expect(prisma.task.updateMany).toHaveBeenCalledWith({
      where: { id: 1000, executionGenerationId: undefined },
      data: { status: 'todo' },
    });

    expect(prisma.notification.create).toHaveBeenCalledTimes(1);
    const notifyArg = prisma.notification.create.mock.calls[0][0] as {
      data: { metadata: string };
    };
    expect(JSON.parse(notifyArg.data.metadata)).toEqual({
      recoveredExecutions: 2,
      updatedTasks: 2,
      updatedSessions: 2,
    });
  });

  test('task が存在しない execution は affectedTaskIds に含まれず task 更新をスキップする', async () => {
    const execWithoutTask = makeStaleExecution({
      id: 3,
      sessionId: 300,
      session: { config: { task: null } },
    });
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => [execWithoutTask]),
        update: mock(async () => ({})),
        count: mock(async () => 0),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(result.recoveredExecutions).toBe(1);
    expect(result.updatedTasks).toBe(0);
    expect(prisma.task.findUnique).not.toHaveBeenCalled();
    // session 巻き戻しはタスクの有無に関係なく行われる
    expect(prisma.agentSession.update).toHaveBeenCalledTimes(1);
  });

  test('task.status が in-progress 以外なら revert しない', async () => {
    const exec = makeStaleExecution({
      id: 4,
      sessionId: 400,
      session: { config: { task: { id: 4000, title: 't4', status: 'blocked' } } },
    });
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => [exec]),
        update: mock(async () => ({})),
        count: mock(async () => 0),
      },
      task: {
        findUnique: mock(async () => ({ id: 4000, status: 'blocked' })),
        update: mock(async () => ({})),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(result.updatedTasks).toBe(0);
    expect(prisma.task.updateMany).not.toHaveBeenCalled();
  });

  test('session に他の生存中の実行が残っていれば session は interrupted 化しない', async () => {
    const exec = makeStaleExecution({ id: 5, sessionId: 500 });
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => [exec]),
        update: mock(async () => ({})),
        count: mock(async () => 1), // NOTE: まだ稼働中の実行がある
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(result.updatedSessions).toBe(0);
    expect(prisma.agentSession.update).not.toHaveBeenCalled();
  });

  test('同一 sessionId の stale 実行が複数あっても重複カウントしない', async () => {
    const exec1 = makeStaleExecution({ id: 6, sessionId: 600 });
    const exec2 = makeStaleExecution({
      id: 7,
      sessionId: 600,
      session: { config: { task: { id: 7000, title: 't7', status: 'todo' } } },
    });
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => [exec1, exec2]),
        update: mock(async () => ({})),
        count: mock(async () => 0),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(result.updatedSessions).toBe(1);
    expect(prisma.agentSession.update).toHaveBeenCalledTimes(1);
  });

  test('reconcile 済みセッションと本流セッションの和集合が pruneStaleWorktreePointers に渡る', async () => {
    const exec = makeStaleExecution({ id: 8, sessionId: 800 });
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => [exec]),
        update: mock(async () => ({})),
        count: mock(async () => 0),
      },
    });
    reconcileOrphanedBlockedSessionsMock.mockImplementation(async () => ({
      reconciledSessionIds: [900],
    }));
    const ctx = makeCtx(prisma);

    await recoverStaleExecutions(ctx);

    expect(pruneStaleWorktreePointersMock).toHaveBeenCalledWith(ctx, new Set([800, 900]));
  });
});

describe('getInterruptedExecutions()', () => {
  test('interrupted ステータスの実行を新しい順・最大50件で問い合わせる', async () => {
    const rows = [
      {
        id: 1,
        sessionId: 1,
        status: 'interrupted',
        claudeSessionId: null,
        output: '',
        createdAt: new Date(),
      },
    ];
    const findMany = mock(async () => rows);
    const prisma = { agentExecution: { findMany } } as unknown as OrchestratorContext['prisma'];

    const result = await getInterruptedExecutions(prisma);

    expect(findMany).toHaveBeenCalledWith({
      where: { status: 'interrupted' },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    expect(result).toBe(rows as unknown as typeof result);
  });
});
