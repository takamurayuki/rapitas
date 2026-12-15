/**
 * stale-execution-recovery.successor テスト
 *
 * 後継実行の有無で cancelled と interrupted が分かれることを検証する。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import {
  makeCtx,
  makeMockPrisma,
  makeStaleExecution,
  recoverStaleExecutions,
  resetRecoveryMocks,
  staleThenLater,
} from './stale-execution-recovery.test-support';

beforeEach(resetRecoveryMocks);

describe('recoverStaleExecutions() — 後継実行による cancelled/interrupted 分岐', () => {
  test('後継実行があれば cancelled 化され、auto-resume 対象リストに入らない', async () => {
    const exec = makeStaleExecution({ id: 20, sessionId: 2000 });
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: staleThenLater([exec], [{ status: 'completed' }]),
        findFirst: mock(async () => null),
        update: mock(async () => ({})),
        count: mock(async () => 0),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(result.recoveredExecutions).toBe(1);
    expect(result.interruptedExecutionIds).toEqual([]);
    expect(prisma.agentExecution.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 20 },
        data: expect.objectContaining({ status: 'cancelled' }),
      }),
    );
  });

  test('後継判定クエリは auto-resume と同一の status 集合・同一タスクスコープで問い合わせる', async () => {
    const exec = makeStaleExecution({ id: 20, sessionId: 2000 });
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: staleThenLater([exec], [{ status: 'failed' }, { status: 'cancelled' }]),
        findFirst: mock(async () => null),
        update: mock(async () => ({})),
        count: mock(async () => 0),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    // NOTE: status 集合は auto-resume と共有の hasNewerExecution がコード側で判定する
    // （where に置くと SQLite が status の索引を選ぶ）。failed / cancelled は後継ではない。
    expect(result.interruptedExecutionIds).toEqual([20]);
    expect(prisma.agentExecution.findMany).toHaveBeenCalledWith({
      where: {
        // A jury cost row (status completed) is not a successor execution.
        command: { not: 'adversarial-review' },
        id: { gt: 20 },
        session: { config: { taskId: 1000 } },
      },
      select: { status: true },
    });
  });

  test('後継が無ければ従来どおり interrupted 化され auto-resume 対象リストに入る', async () => {
    const exec = makeStaleExecution({ id: 22, sessionId: 2200 });
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: staleThenLater([exec], []),
        findFirst: mock(async () => null),
        update: mock(async () => ({})),
        count: mock(async () => 0),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(result.interruptedExecutionIds).toEqual([22]);
    expect(prisma.agentExecution.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 22 },
        data: expect.objectContaining({ status: 'interrupted' }),
      }),
    );
  });

  test('taskId が取得できない場合は後継判定せず安全側で interrupted 化する', async () => {
    const exec = makeStaleExecution({
      id: 23,
      sessionId: 2300,
      session: { config: { task: null } },
    });
    const prisma = makeMockPrisma({
      agentExecution: {
        findMany: staleThenLater([exec], [{ status: 'completed' }]),
        findFirst: mock(async () => null),
        update: mock(async () => ({})),
        count: mock(async () => 0),
      },
    });
    const ctx = makeCtx(prisma);

    const result = await recoverStaleExecutions(ctx);

    expect(prisma.agentExecution.findMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ select: { status: true } }),
    );
    expect(result.interruptedExecutionIds).toEqual([23]);
    expect(prisma.agentExecution.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 23 },
        data: expect.objectContaining({ status: 'interrupted' }),
      }),
    );
  });
});
