/**
 * log-chunk-manager — lastQueuedSequence lets a tool call point at the log
 * chunk that announced it (task 1218 deviation context lookup).
 */
import { describe, expect, mock, test } from 'bun:test';
import { createLogChunkManager } from './log-chunk-manager';
import type { LogManagerContext } from './execution-helpers-types';

function makeCtx(initialSequenceNumber: number): LogManagerContext {
  return {
    prisma: {
      agentExecutionLog: { createMany: mock(async () => ({ count: 1 })) },
    } as unknown as LogManagerContext['prisma'],
    executionId: 1,
    initialSequenceNumber,
  };
}

describe('lastQueuedSequence', () => {
  test('tracks the sequence number the latest chunk receives, before and after flush', async () => {
    const manager = createLogChunkManager(makeCtx(10));
    expect(manager.lastQueuedSequence()).toBe(9);
    manager.addChunk('a', false);
    manager.addChunk('b', false);
    expect(manager.lastQueuedSequence()).toBe(11);
    await manager.flushLogChunks();
    expect(manager.lastQueuedSequence()).toBe(11);
    manager.addChunk('c', false);
    expect(manager.lastQueuedSequence()).toBe(12);
    await manager.cleanup();
  });
});

describe('sequence numbers across a failed write', () => {
  test('書き込み失敗後の再送で sequenceNumber が変わらない', async () => {
    const saved: Array<{ logChunk: string; sequenceNumber: number }> = [];
    let calls = 0;
    const ctx = makeCtx(10);
    ctx.prisma.agentExecutionLog.createMany = mock(async ({ data }: { data: typeof saved }) => {
      if (++calls === 1) throw new Error('Socket timeout');
      saved.push(...data);
      return { count: data.length };
    }) as unknown as typeof ctx.prisma.agentExecutionLog.createMany;
    const manager = createLogChunkManager(ctx);

    manager.addChunk('a', false);
    const failing = manager.flushLogChunks();
    manager.addChunk('b', false);
    const announced = manager.lastQueuedSequence();
    await failing;
    expect(manager.lastQueuedSequence()).toBe(announced);
    await manager.cleanup();

    expect(saved.map((row) => [row.logChunk, row.sequenceNumber])).toEqual([
      ['a', 10],
      ['b', 11],
    ]);
  });
});
