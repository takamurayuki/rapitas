/**
 * log-chunk-manager ユニットテスト
 *
 * バッチ書き込み（addChunk → flush）、失敗時のチャンク再キュー、
 * cleanup による最終フラッシュを検証する。
 * setInterval は各テスト終了時に必ず cleanup() で解除し、プロセスに
 * タイマーを残さない。
 */
import { beforeEach, describe, expect, test, mock } from 'bun:test';
import type { LogManagerContext } from './execution-helpers-types';
import type { OrchestratorContext } from './types';

const errors: Array<{ detail: Record<string, unknown>; message: string }> = [];
mock.module('../../../config/logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: (detail: Record<string, unknown>, message: string) => errors.push({ detail, message }),
  }),
}));

const { createLogChunkManager } = await import('./log-chunk-manager');
const { releaseExecutionResources } = await import('./task-executor-setup');

type LogEntry = {
  executionId: number;
  logChunk: string;
  logType: string;
  sequenceNumber: number;
  timestamp: Date;
};

/** テスト用の LogManagerContext を、createMany の挙動を差し替え可能な形で構築する */
function makeCtx(
  createManyImpl: (args: { data: LogEntry[] }) => Promise<unknown>,
  initialSequenceNumber = 0,
): LogManagerContext {
  return {
    prisma: {
      agentExecutionLog: { createMany: mock(createManyImpl) },
    } as unknown as LogManagerContext['prisma'],
    executionId: 42,
    initialSequenceNumber,
  };
}

/**
 * createMany whose first `failures` calls reject; `held` keeps the first call pending
 * until release() is called.
 */
function scriptedDb({ failures = 0, held = false } = {}) {
  const saved: LogEntry[] = [];
  let calls = 0;
  let release = () => {};
  const gate = held ? new Promise<void>((resolve) => (release = resolve)) : undefined;
  const ctx = makeCtx(async ({ data }) => {
    const call = ++calls;
    if (call === 1) await gate;
    if (call <= failures) throw new Error('Socket timeout');
    saved.push(...data);
    return { count: data.length };
  });
  return {
    ctx,
    release: () => release(),
    calls: () => calls,
    chunks: () => saved.map((entry) => entry.logChunk),
    numbers: () => saved.map((entry) => entry.sequenceNumber),
  };
}

const gaveUp = () => errors.filter((e) => e.message === 'Gave up saving log chunks');

describe('createLogChunkManager', () => {
  beforeEach(() => {
    errors.length = 0;
  });

  test('保留チャンクが無い場合、flushLogChunks は createMany を呼ばない', async () => {
    const createManyMock = mock(async () => ({ count: 0 }));
    const ctx = makeCtx(createManyMock);
    const manager = createLogChunkManager(ctx);

    await manager.flushLogChunks();
    expect(createManyMock).not.toHaveBeenCalled();

    await manager.cleanup();
    expect(createManyMock).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });

  test('addChunk 後の flush で正しい logType・連番の連番が保存される', async () => {
    let savedData: LogEntry[] = [];
    const ctx = makeCtx(async ({ data }) => {
      savedData = data;
      return { count: data.length };
    }, 10);
    const manager = createLogChunkManager(ctx);

    manager.addChunk('stdout chunk', false);
    manager.addChunk('stderr chunk', true);
    await manager.flushLogChunks();

    expect(savedData).toHaveLength(2);
    expect(savedData[0]).toMatchObject({
      executionId: 42,
      logChunk: 'stdout chunk',
      logType: 'stdout',
      sequenceNumber: 10,
    });
    expect(savedData[1]).toMatchObject({
      executionId: 42,
      logChunk: 'stderr chunk',
      logType: 'stderr',
      sequenceNumber: 11,
    });
    expect(savedData[0]!.timestamp).toBeInstanceOf(Date);

    await manager.cleanup();
  });

  test('createMany が失敗した場合、保留チャンクは失われず再キューされる', async () => {
    let callCount = 0;
    const ctx = makeCtx(async () => {
      callCount++;
      throw new Error('db unavailable');
    });
    const manager = createLogChunkManager(ctx);

    manager.addChunk('chunk-1', false);
    await manager.flushLogChunks();
    expect(callCount).toBe(1);

    // 失敗したチャンクが再キューされているので、次の flush で再送される。
    let secondCallData: LogEntry[] = [];
    (
      ctx.prisma.agentExecutionLog.createMany as unknown as {
        mockImplementation: (fn: unknown) => void;
      }
    ).mockImplementation(async ({ data }: { data: LogEntry[] }) => {
      secondCallData = data;
      return { count: data.length };
    });
    await manager.flushLogChunks();

    expect(secondCallData.map((e) => e.logChunk)).toEqual(['chunk-1']);

    await manager.cleanup();
  });

  test('同時に flushLogChunks を呼んでも二重送信されない（pendingLogSave ガード）', async () => {
    let resolveFirst: (() => void) | undefined;
    let callCount = 0;
    const ctx = makeCtx(async () => {
      callCount++;
      await new Promise<void>((resolve) => {
        resolveFirst = resolve;
      });
      return { count: 1 };
    });
    const manager = createLogChunkManager(ctx);

    manager.addChunk('chunk-a', false);
    const firstFlush = manager.flushLogChunks();
    const secondFlush = manager.flushLogChunks();

    resolveFirst?.();
    await Promise.all([firstFlush, secondFlush]);

    expect(callCount).toBe(1);

    await manager.cleanup();
  });

  test('cleanup はタイマーを止め、残っているチャンクを最終フラッシュする', async () => {
    let savedData: LogEntry[] = [];
    const ctx = makeCtx(async ({ data }) => {
      savedData = data;
      return { count: data.length };
    });
    const manager = createLogChunkManager(ctx);

    manager.addChunk('final chunk', false);
    await manager.cleanup();

    expect(savedData.map((e) => e.logChunk)).toEqual(['final chunk']);
  });

  test('cleanup は3回目の書き込みで成功すれば行を保存する', async () => {
    const db = scriptedDb({ failures: 2 });
    const manager = createLogChunkManager(db.ctx);

    manager.addChunk('a', false);
    await manager.cleanup();

    expect(db.chunks()).toEqual(['a']);
    expect(db.calls()).toBe(3);
    expect(gaveUp()).toEqual([]);
  });

  test('書き込みが失敗し続けても cleanup は終了し保存できなかった件数を ERROR に残す', async () => {
    const db = scriptedDb({ failures: Infinity });
    const manager = createLogChunkManager(db.ctx);

    manager.addChunk('a', false);
    manager.addChunk('b', false);
    await manager.cleanup();

    expect(db.calls()).toBe(3);
    expect(gaveUp().map((e) => e.detail)).toEqual([{ executionId: 42, unsavedCount: 2 }]);
    expect(errors.filter((e) => e.message === 'Failed to save log chunks')).toHaveLength(3);
  });

  test('cleanup の書き込みが1回失敗しても再送して保存する', async () => {
    const db = scriptedDb({ failures: 1 });
    const manager = createLogChunkManager(db.ctx);

    manager.addChunk('a', false);
    await manager.cleanup();

    expect(db.chunks()).toEqual(['a']);
  });

  for (const [label, failures] of [
    ['成功', 0],
    ['失敗', 1],
  ] as const) {
    test(`定期書き込みの実行中に cleanup を呼んでも保留中の行が保存される(${label})`, async () => {
      const db = scriptedDb({ failures, held: true });
      const manager = createLogChunkManager(db.ctx);

      manager.addChunk('in-flight', false);
      const inFlight = manager.flushLogChunks();
      manager.addChunk('added-later', false);
      const closing = manager.cleanup();
      db.release();
      await Promise.all([inFlight, closing]);

      expect(db.chunks()).toEqual(['in-flight', 'added-later']);
      expect(db.numbers()).toEqual([0, 1]);
    });
  }

  test('cleanup を同時に呼んでも同じ行を二重に保存しない', async () => {
    const db = scriptedDb({ held: true });
    const manager = createLogChunkManager(db.ctx);
    const savedWhenResolved: string[][] = [];
    const close = () => manager.cleanup().then(() => savedWhenResolved.push(db.chunks()));

    manager.addChunk('a', false);
    const both = [close(), close()];
    // Lets both reach the held write before it is released.
    await new Promise((resolve) => setTimeout(resolve, 10));
    db.release();
    await Promise.all(both);

    expect(db.chunks()).toEqual(['a']);
    expect(savedWhenResolved).toEqual([['a'], ['a']]);
  });

  test('後処理が失敗しても行を保存し cleanup は失敗を返す', async () => {
    const db = scriptedDb();
    const manager = createLogChunkManager(db.ctx);
    let finalized = false;
    manager.registerCleanup(async () => {
      throw new Error('handler failed');
    });
    manager.registerFinalizer(async () => {
      finalized = true;
    });

    manager.addChunk('a', false);
    await expect(manager.cleanup()).rejects.toThrow('handler failed');

    expect(db.chunks()).toEqual(['a']);
    expect(finalized).toBe(true);
  });

  test('releaseExecutionResources から定期書き込み中に解放しても行が保存される', async () => {
    const db = scriptedDb({ held: true });
    const manager = createLogChunkManager(db.ctx);
    const ctx = {
      activeExecutions: new Map(),
      activeAgents: new Map(),
    } as unknown as OrchestratorContext;

    manager.addChunk('in-flight', false);
    // Waits for the interval timer itself to start the write.
    while (db.calls() === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    manager.addChunk('added-later', false);
    let savedAtRelease: string[] = [];
    const releasing = releaseExecutionResources(ctx, {
      executionId: 42,
      cleanupLogs: manager.cleanup,
      agentIds: [],
    }).then(() => (savedAtRelease = db.chunks()));
    await new Promise((resolve) => setTimeout(resolve, 10));
    db.release();
    await releasing;
    // The held write lands after release() even when nobody awaited it.
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(savedAtRelease).toEqual(['in-flight', 'added-later']);
  });
});
