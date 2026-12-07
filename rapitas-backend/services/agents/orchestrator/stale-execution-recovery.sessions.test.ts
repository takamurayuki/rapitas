/**
 * stale-execution-recovery.sessions テスト
 *
 * 孤児セッションの終端整合と、個別失敗・最上位の失敗でも続行することを検証する。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import {
  makeCtx,
  makeMockPrisma,
  makeStaleExecution,
  reconcileOrphanedBlockedSessionsMock,
  recoverStaleExecutions,
  resetRecoveryMocks,
} from './stale-execution-recovery.test-support';

beforeEach(resetRecoveryMocks);

describe('recoverStaleExecutions() — 孤児セッションの終端整合', () => {
  test('stale 実行0件の経路でも live 実行を持たない active セッションは interrupted 化される', async () => {
    // 570事例: stale な実行行が無いのにセッションだけ active のまま残るケース
    const prisma = makeMockPrisma({
      agentSession: {
        findMany: mock(async () => [{ id: 42 }]),
        update: mock(async () => ({})),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(prisma.agentSession.findMany).toHaveBeenCalledWith({
      where: { status: { in: ['active', 'running'] } },
      select: { id: true },
    });
    expect(prisma.agentSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 42 },
        data: expect.objectContaining({ status: 'interrupted' }),
      }),
    );
    expect(result.updatedSessions).toBe(1);
  });

  test('live 実行が残る active セッションは是正しない', async () => {
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => []),
        findFirst: mock(async () => null),
        update: mock(async () => ({})),
        count: mock(async () => 1), // NOTE: セッション配下にまだ稼働中の実行がある
      },
      agentSession: {
        findMany: mock(async () => [{ id: 43 }]),
        update: mock(async () => ({})),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(prisma.agentSession.update).not.toHaveBeenCalled();
    expect(result.updatedSessions).toBe(0);
  });

  test('post_processing 中の実行を持つセッションは孤児と誤判定されない', async () => {
    // 実測(session 3886〜3893): CLI 終了直後・後処理中のセッションが live 判定から
    // 漏れて interrupted 化され、評価母集団から消えていた。
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => []),
        findFirst: mock(async () => null),
        update: mock(async () => ({})),
        count: mock(async (args: { where: { status: { in: string[] } } }) =>
          args.where.status.in.includes('post_processing') ? 1 : 0,
        ),
      },
      agentSession: {
        findMany: mock(async () => [{ id: 3886 }]),
        update: mock(async () => ({})),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(prisma.agentSession.update).not.toHaveBeenCalled();
    expect(result.updatedSessions).toBe(0);
  });

  test('canceling 中の実行を持つセッションも孤児と誤判定されない', async () => {
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => []),
        findFirst: mock(async () => null),
        update: mock(async () => ({})),
        count: mock(async (args: { where: { status: { in: string[] } } }) =>
          args.where.status.in.includes('canceling') ? 1 : 0,
        ),
      },
      agentSession: {
        findMany: mock(async () => [{ id: 3887 }]),
        update: mock(async () => ({})),
      },
    });
    const ctx = makeCtx(prisma);

    expect((await recoverStaleExecutions(ctx)).updatedSessions).toBe(0);
    expect(prisma.agentSession.update).not.toHaveBeenCalled();
  });

  test('全実行が終端なら従来どおり interrupted 化される(真の孤児は回収を続ける)', async () => {
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => []),
        findFirst: mock(async () => null),
        update: mock(async () => ({})),
        count: mock(async () => 0), // 未終端の実行が1件も無い = 真の孤児
      },
      agentSession: {
        findMany: mock(async () => [{ id: 3888 }]),
        update: mock(async () => ({})),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(result.updatedSessions).toBe(1);
    expect(prisma.agentSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 3888 },
        data: expect.objectContaining({ status: 'interrupted' }),
      }),
    );
  });

  test('stale 実行ありの経路でも孤児セッション是正が実行され updatedSessions に合算される', async () => {
    const exec = makeStaleExecution({ id: 24, sessionId: 600 });
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => [exec]),
        findFirst: mock(async () => null),
        update: mock(async () => ({})),
        count: mock(async () => 0),
      },
      agentSession: {
        findMany: mock(async () => [{ id: 42 }]),
        update: mock(async () => ({})),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    // 本流の session 巻き戻し(600) + 孤児是正(42) の合算
    expect(result.updatedSessions).toBe(2);
    expect(prisma.agentSession.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 600 } }),
    );
    expect(prisma.agentSession.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 42 } }),
    );
  });
});

describe('recoverStaleExecutions() — 個別失敗時のフォールトトレランス', () => {
  test('1件の execution update 失敗が他の execution の復旧を妨げない', async () => {
    const exec1 = makeStaleExecution({ id: 10, sessionId: 1000 });
    const exec2 = makeStaleExecution({
      id: 11,
      sessionId: 1100,
      session: { config: { task: { id: 11000, title: 't11', status: 'in-progress' } } },
    });
    const update = mock(async ({ where }: { where: { id: number } }) => {
      if (where.id === 10) throw new Error('DB write failed');
      return {};
    });
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => [exec1, exec2]),
        update,
        count: mock(async () => 0),
      },
      task: {
        findUnique: mock(async () => ({ id: 11000, status: 'in-progress' })),
        update: mock(async () => ({})),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(result.recoveredExecutions).toBe(1);
    expect(result.interruptedExecutionIds).toEqual([11]);
    // 失敗した exec1 の sessionId は affectedSessionIds に入らない
    expect(result.updatedSessions).toBe(1);
  });

  test('agentExecution.count 失敗時もクラッシュせず処理を継続する', async () => {
    const exec = makeStaleExecution({ id: 12, sessionId: 1200 });
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => [exec]),
        update: mock(async () => ({})),
        count: mock(async () => {
          throw new Error('count query failed');
        }),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(result.recoveredExecutions).toBe(1);
    expect(result.updatedSessions).toBe(0);
    expect(prisma.agentSession.update).not.toHaveBeenCalled();
  });

  test('task.findUnique 失敗時もクラッシュせず処理を継続する', async () => {
    const exec = makeStaleExecution({ id: 13, sessionId: 1300 });
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => [exec]),
        update: mock(async () => ({})),
        count: mock(async () => 0),
      },
      task: {
        findUnique: mock(async () => {
          throw new Error('task lookup failed');
        }),
        update: mock(async () => ({})),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(result.updatedTasks).toBe(0);
    expect(prisma.task.updateMany).not.toHaveBeenCalled();
  });

  test('通知作成の失敗は recoverStaleExecutions 全体を失敗させない', async () => {
    const exec = makeStaleExecution({ id: 14, sessionId: 1400 });
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => [exec]),
        update: mock(async () => ({})),
        count: mock(async () => 0),
      },
      notification: {
        create: mock(async () => {
          throw new Error('notification write failed');
        }),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(result.recoveredExecutions).toBe(1);
  });

  test('最上位クエリが失敗しても throw せずゼロ値の結果を返す', async () => {
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: mock(async () => {
          throw new Error('connection lost');
        }),
        update: mock(async () => ({})),
        count: mock(async () => 0),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(result).toEqual({
      recoveredExecutions: 0,
      updatedTasks: 0,
      updatedSessions: 0,
      interruptedExecutionIds: [],
      reconciledBlockedSessions: 0,
      prunedWorktreePointers: 0,
    });
    // 最上位 catch に落ちるため reconcile/prune にすら到達しない
    expect(reconcileOrphanedBlockedSessionsMock).not.toHaveBeenCalled();
  });
});
