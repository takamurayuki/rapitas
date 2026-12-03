/**
 * continuation-executor 解放テスト
 *
 * executeContinuationInternal() が実行を登録した後、エージェント起動前の
 * どの段階で失敗してもメモリ上の登録とログの interval を解放し、実行行と
 * タスクの状態を変えないことを検証する。
 */
import { describe, test, expect, beforeEach, mock } from 'bun:test';
import {
  executeContinuationInternal,
  removeAgentMock,
  agentExecuteMock,
  fileLoggerSpies,
  createLogChunkManagerMock,
  setupQuestionDetectedHandlerMock,
  setupOutputHandlerMock,
  handleExecutionErrorMock,
  makeExecution,
  makePrisma,
  makeCtx,
  resetMocks,
} from './continuation-executor.test-helpers';
import type { OrchestratorContext } from './types';

const cleanupMock = mock(async () => {});

beforeEach(() => {
  resetMocks();
  cleanupMock.mockClear();
  cleanupMock.mockImplementation(async () => {});
  createLogChunkManagerMock.mockImplementation(() => ({ cleanup: cleanupMock }));
});

function setup(overrides: Record<string, unknown> = {}) {
  const prisma = makePrisma(overrides);
  const ctx = makeCtx({ prisma: prisma as unknown as OrchestratorContext['prisma'] });
  return { prisma, ctx };
}

function expectReleased(ctx: OrchestratorContext): void {
  expect(ctx.activeExecutions.size).toBe(0);
  expect(ctx.activeAgents.size).toBe(0);
  expect(removeAgentMock).toHaveBeenCalledWith('agent-1');
}

function expectStateUntouched(prisma: ReturnType<typeof makePrisma>): void {
  expect(prisma.task.update).not.toHaveBeenCalled();
  expect(handleExecutionErrorMock).not.toHaveBeenCalled();
  expect(agentExecuteMock).not.toHaveBeenCalled();
}

describe('executeContinuationInternal() — 開始前の失敗でも登録を解放する', () => {
  test('agentExecutionLog.findMany が失敗 → 解放し、行とタスクは書き換えない', async () => {
    const { prisma, ctx } = setup({
      agentExecutionLog: {
        findMany: async () => {
          throw new Error('findMany boom');
        },
      },
    });

    await expect(executeContinuationInternal(ctx, 10, 'r')).rejects.toThrow('findMany boom');

    expectReleased(ctx);
    expect(prisma.agentExecution.update).not.toHaveBeenCalled();
    expectStateUntouched(prisma);
  });

  test('running への update が失敗 → 解放し、ログの interval を止める', async () => {
    const { prisma, ctx } = setup({
      agentExecution: {
        findUnique: async () => makeExecution(),
        update: async () => {
          throw new Error('Socket timeout');
        },
      },
    });

    await expect(executeContinuationInternal(ctx, 10, 'r')).rejects.toThrow('Socket timeout');

    expectReleased(ctx);
    expect(cleanupMock).toHaveBeenCalledTimes(1);
    expect(fileLoggerSpies.flush).toHaveBeenCalledTimes(1);
    expectStateUntouched(prisma);
  });

  test('setupQuestionDetectedHandler が失敗 → 解放する', async () => {
    setupQuestionDetectedHandlerMock.mockImplementationOnce(() => {
      throw new Error('question handler boom');
    });
    const { prisma, ctx } = setup();

    await expect(executeContinuationInternal(ctx, 10, 'r')).rejects.toThrow(
      'question handler boom',
    );

    expectReleased(ctx);
    expectStateUntouched(prisma);
  });

  test('setupOutputHandler が失敗 → 解放し、ログの interval を止める', async () => {
    setupOutputHandlerMock.mockImplementationOnce(() => {
      throw new Error('output handler boom');
    });
    const { prisma, ctx } = setup();

    await expect(executeContinuationInternal(ctx, 10, 'r')).rejects.toThrow('output handler boom');

    expectReleased(ctx);
    expect(cleanupMock).toHaveBeenCalledTimes(1);
    expectStateUntouched(prisma);
  });

  test('ログ cleanup が reject しても Map は空になり、実行結果は変わらない', async () => {
    cleanupMock.mockImplementation(async () => {
      throw new Error('cleanup boom');
    });
    const { ctx } = setup();

    const result = await executeContinuationInternal(ctx, 10, 'r');

    expect(result.success).toBe(true);
    expectReleased(ctx);
  });
});
