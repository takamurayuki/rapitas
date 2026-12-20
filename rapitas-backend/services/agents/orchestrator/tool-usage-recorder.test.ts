/**
 * tool-usage-recorder — from one stream line to the stored tool_usage row (task 2072).
 */
import { describe, expect, mock, test } from 'bun:test';

mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../workflow/plan-deviation/operation-store', () => ({
  DEFAULT_MAX_OPERATION_LINES: 5000,
  getDeviationDataDir: () => '',
  createOperationStore: () => ({ recordToolUse: () => 1 }),
  getOperationStore: () => ({ recordToolUse: () => 1 }),
}));
mock.module('../../workflow/execution-turn-profile', () => ({
  getTurnProfileStore: () => ({ recordToolCall: () => {}, readToolCalls: () => null }),
  createTurnProfileStore: () => ({ recordToolCall: () => {}, readToolCalls: () => null }),
  toToolCallRecord: () => ({ tool: '', at: '' }),
  buildExecutionTurnProfile: () => ({}),
  summarizeTurnProfiles: () => ({}),
}));

const { ClaudeCodeAgent } = await import('../claude-code/agent-core');
const { processLine } = await import('../../../workers/output-parser-handlers');
const { setupOutputHandler } = await import('./execution-handlers');
const { createLogChunkManager } = await import('./log-chunk-manager');

import type { ToolInfo } from '../../../workers/output-parser-handlers';
import type { OutputHandlerContext } from './execution-helpers-types';

interface Row {
  id: number;
  executionId: number;
  logType: string;
  logChunk: string;
  sequenceNumber: number;
}

/** In-memory AgentExecutionLog with switchable failures. */
function fakeDb() {
  const rows: Row[] = [];
  const faults = {
    write: false,
    read: false,
    batchFailures: 0,
    hold: null as Promise<void> | null,
  };
  const insert = (data: Omit<Row, 'id'>) => rows.push({ id: rows.length + 1, ...data });
  const prisma = {
    agentExecution: { updateMany: async () => ({ count: 1 }) },
    agentExecutionLog: {
      createMany: async ({ data }: { data: Omit<Row, 'id'>[] }) => {
        if (faults.hold) await faults.hold;
        if (faults.batchFailures-- > 0) throw new Error('Socket timeout');
        data.forEach(insert);
      },
      create: async ({ data }: { data: Omit<Row, 'id'> }) => {
        if (faults.write) throw new Error('database is locked');
        insert(data);
      },
      update: async ({ where, data }: { where: { id: number }; data: Partial<Row> }) => {
        if (faults.write) throw new Error('database is locked');
        Object.assign(rows.find((r) => r.id === where.id)!, data);
      },
      findFirst: async ({ where }: { where: { executionId: number; logType: string } }) => {
        if (faults.read) throw new Error('database is locked');
        return (
          rows.find((r) => r.executionId === where.executionId && r.logType === where.logType) ??
          null
        );
      },
    },
  };
  const usage = () => rows.filter((r) => r.logType === 'tool_usage');
  return { rows, faults, prisma, usage };
}

/** One run segment wired the way production wires it. */
function segment(db: ReturnType<typeof fakeDb>, initialSequenceNumber = 0) {
  const agent = new ClaudeCodeAgent('agent-1', 'test', {});
  const logManager = createLogChunkManager({
    prisma: db.prisma as never,
    executionId: 7,
    initialSequenceNumber,
  });
  const ctx = {
    prisma: db.prisma,
    executionId: 7,
    sessionId: 1,
    taskId: 1,
    state: { status: 'running', output: '' },
    agentInfo: {},
    fileLogger: { logOutput: () => {} },
    emitEvent: () => {},
  } as unknown as OutputHandlerContext;
  setupOutputHandler(agent, ctx, logManager);
  const activeTools = new Map<string, ToolInfo>();
  const feed = (message: unknown) =>
    processLine(JSON.stringify(message), activeTools, { timeoutSeconds: 300 }, (m) =>
      agent.handleWorkerMessageInternal(m as never),
    );
  let next = 0;
  const call = (name: string, content: unknown) => {
    const id = `t${next++}`;
    feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: {} }] } });
    feed({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id, content }] },
    });
  };
  return { agent, logManager, feed, call };
}

const stored = (db: ReturnType<typeof fakeDb>) => JSON.parse(db.usage()[0].logChunk);

describe('tool usage recording', () => {
  test('records one tool_usage row with count, chars and max per tool', async () => {
    const db = fakeDb();
    const { logManager, call } = segment(db);
    call('Read', 'a'.repeat(10));
    call('Read', 'b'.repeat(30));
    call('Bash', [{ type: 'text', text: 'ok' }]);
    await logManager.cleanup();

    expect(db.usage()).toHaveLength(1);
    expect(stored(db)).toEqual({
      Read: { count: 2, chars: 40, max: 30 },
      Bash: { count: 1, chars: 2, max: 2 },
    });
    const others = db.rows.filter((r) => r.logType !== 'tool_usage');
    expect(db.usage()[0].sequenceNumber).toBeGreaterThan(
      Math.max(...others.map((r) => r.sequenceNumber)),
    );
  });

  test('keeps the row when the execution fails', async () => {
    const db = fakeDb();
    const { logManager, call } = segment(db);
    const run = async () => {
      try {
        call('Grep', 'abc');
        throw new Error('agent crashed');
      } finally {
        await logManager.cleanup();
      }
    };
    await expect(run()).rejects.toThrow('agent crashed');
    expect(stored(db)).toEqual({ Grep: { count: 1, chars: 3, max: 3 } });
  });

  const boom = async () => {
    throw new Error('cleanup failed');
  };
  const throwsAtOnce = (): Promise<void> => {
    throw new Error('cleanup failed');
  };

  test.each([
    ['the only cleanup handler rejects', [boom]],
    ['a cleanup handler throws synchronously', [throwsAtOnce]],
    ['one of several cleanup handlers rejects', [async () => {}, boom, async () => {}]],
  ])('keeps the row when %s', async (_case, handlers) => {
    const db = fakeDb();
    const { logManager, call } = segment(db);
    handlers.forEach((handler) => logManager.registerCleanup(handler));
    call('Read', 'abcd');
    await expect(logManager.cleanup()).rejects.toThrow('cleanup failed');
    expect(db.usage()).toHaveLength(1);
    expect(stored(db)).toEqual({ Read: { count: 1, chars: 4, max: 4 } });
  });

  test('waits for the other cleanup handlers before writing the row', async () => {
    const db = fakeDb();
    const { logManager, call } = segment(db);
    logManager.registerCleanup(boom);
    logManager.registerCleanup(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      call('Bash', 'late');
    });
    await expect(logManager.cleanup()).rejects.toThrow('cleanup failed');
    expect(stored(db)).toEqual({ Bash: { count: 1, chars: 4, max: 4 } });
  });

  test('keeps the row when the execution is stopped', async () => {
    const db = fakeDb();
    const { logManager, call, feed } = segment(db);
    call('Read', 'abcd');
    // A call still in flight: no result and no parse-complete.
    feed({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: {} }] },
    });
    await logManager.cleanup();
    expect(stored(db)).toEqual({ Read: { count: 1, chars: 4, max: 4 } });
  });

  test('writes no row when the stream has no tool result', async () => {
    const db = fakeDb();
    const { agent, logManager, feed } = segment(db);
    feed({ type: 'assistant', message: { content: [{ type: 'text', text: 'hello' }] } });
    await logManager.cleanup();
    expect(db.usage()).toHaveLength(0);
    expect(db.rows.map((r) => r.logChunk)).toEqual(['hello']);
    expect(agent.outputBuffer).toBe('hello');
  });

  test('never stores the result body', async () => {
    const db = fakeDb();
    const { logManager, call } = segment(db);
    call('Read', 'SECRET-TOKEN-VALUE');
    await logManager.cleanup();
    expect(JSON.stringify(db.rows)).not.toContain('SECRET-TOKEN-VALUE');
  });

  test('merges segments into a single row', async () => {
    const db = fakeDb();
    const first = segment(db);
    first.call('Read', 'a'.repeat(50));
    await first.logManager.cleanup();
    const second = segment(db, 100);
    second.call('Read', 'ab');
    second.call('Bash', 'abc');
    await second.logManager.cleanup();

    expect(db.usage()).toHaveLength(1);
    expect(stored(db)).toEqual({
      Read: { count: 2, chars: 52, max: 50 },
      Bash: { count: 1, chars: 3, max: 3 },
    });
  });

  test('does not double count when cleanup runs twice', async () => {
    const db = fakeDb();
    const { logManager, call } = segment(db);
    call('Read', 'abc');
    await Promise.all([logManager.cleanup(), logManager.cleanup()]);
    await logManager.cleanup();
    expect(db.usage()).toHaveLength(1);
    expect(stored(db)).toEqual({ Read: { count: 1, chars: 3, max: 3 } });
  });

  test('does not fail cleanup when the write throws', async () => {
    const db = fakeDb();
    const { logManager, call } = segment(db);
    call('Read', 'abc');
    db.faults.write = true;
    await expect(logManager.cleanup()).resolves.toBeUndefined();
    expect(db.usage()).toHaveLength(0);
  });

  test('does not add a second row when the existing row cannot be read', async () => {
    const db = fakeDb();
    const first = segment(db);
    first.call('Read', 'abc');
    await first.logManager.cleanup();
    const second = segment(db, 100);
    second.call('Read', 'abc');
    db.faults.read = true;
    await expect(second.logManager.cleanup()).resolves.toBeUndefined();
    expect(db.usage()).toHaveLength(1);
  });

  test('writes the row even while a periodic flush is in flight', async () => {
    const db = fakeDb();
    const { logManager, call } = segment(db);
    let release = () => {};
    db.faults.hold = new Promise<void>((resolve) => (release = resolve));
    call('Read', 'abc');
    const inFlight = logManager.flushLogChunks();
    const closing = logManager.cleanup();
    release();
    await Promise.all([inFlight, closing]);
    expect(db.usage()).toHaveLength(1);
    const numbers = db.rows.map((r) => r.sequenceNumber);
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  test('a chunk keeps the number announced to the tool call after a failed flush', async () => {
    const db = fakeDb();
    const { logManager, call } = segment(db);
    db.faults.batchFailures = 1;
    call('Read', 'abc');
    const announced = logManager.lastQueuedSequence();
    await logManager.flushLogChunks();
    await logManager.cleanup();

    const chunks = db.rows.filter((r) => r.logType !== 'tool_usage');
    expect(chunks.at(-1)?.sequenceNumber).toBe(announced);
    expect(db.usage()[0].sequenceNumber).toBe(announced + 1);
  });
});
