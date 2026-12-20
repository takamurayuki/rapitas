/**
 * Every reader of AgentExecutionLog that feeds a prompt, a judgement or a screen
 * leaves the tool_usage row out (task 2072).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const MARK = 'TOOL-USAGE-MARK';

const logs = [
  { id: 1, executionId: 7, logType: 'stdout', logChunk: 'first ', sequenceNumber: 0 },
  { id: 2, executionId: 7, logType: 'stderr', logChunk: 'second', sequenceNumber: 5 },
  { id: 3, executionId: 7, logType: 'tool_usage', logChunk: MARK, sequenceNumber: 6 },
].map((row) => ({ ...row, timestamp: new Date(0), createdAt: new Date(0) }));

type Query = {
  where?: {
    logType?: string | { not: string };
    sequenceNumber?: { gt?: number; gte?: number; lte?: number };
  };
  orderBy?: { sequenceNumber?: 'asc' | 'desc' };
  take?: number;
};

/** Apply the query to the rows, so a missing exclusion lets the mark through. */
function select(query: Query = {}) {
  const { logType, sequenceNumber } = query.where ?? {};
  const rows = logs.filter(
    (r) =>
      (typeof logType === 'string' ? r.logType === logType : r.logType !== logType?.not) &&
      r.sequenceNumber > (sequenceNumber?.gt ?? -1) &&
      r.sequenceNumber >= (sequenceNumber?.gte ?? 0) &&
      r.sequenceNumber <= (sequenceNumber?.lte ?? Infinity),
  );
  if (query.orderBy?.sequenceNumber === 'desc') rows.reverse();
  return rows.slice(0, query.take ?? rows.length);
}
const agentExecutionLog = {
  findMany: async (q?: Query) => select(q),
  findFirst: async (q?: Query) => select(q)[0] ?? null,
  count: async (q?: Query) => select(q).length,
  aggregate: async (q?: Query) => {
    const numbers = select(q).map((r) => r.sequenceNumber);
    return {
      _min: { sequenceNumber: numbers.length ? Math.min(...numbers) : null },
      _max: { sequenceNumber: numbers.length ? Math.max(...numbers) : null },
    };
  },
};

let execution: Record<string, unknown> = {};
const prisma = {
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  agentExecutionLog,
  agentExecution: {
    findUnique: async (q: { include?: { executionLogs?: Query } }) =>
      q.include?.executionLogs
        ? { ...execution, executionLogs: select(q.include.executionLogs) }
        : execution,
    findFirst: async () => execution,
    update: async () => ({}),
    updateMany: async () => ({ count: 1 }),
  },
  developerModeConfig: {
    findUnique: async (q: {
      include?: {
        agentSessions?: {
          include?: {
            agentExecutions?: {
              include?: { executionLogs?: Query; _count?: unknown };
            };
          };
        };
      };
      select?: unknown;
    }) => {
      if (q.select) return { agentSessions: [{ id: 20 }] };
      const include = q.include?.agentSessions?.include?.agentExecutions?.include;
      const at = new Date(0);
      const row = {
        id: 7,
        status: 'completed',
        createdAt: at,
        startedAt: at,
        completedAt: at,
        artifacts: null,
        ...(include?.executionLogs && { executionLogs: select(include.executionLogs) }),
        ...(include?._count !== undefined && { _count: { executionLogs: logs.length } }),
      };
      return { agentSessions: [{ id: 20, mode: 'workflow-verifier', agentExecutions: [row] }] };
    },
  },
  workflowTransition: { findMany: async () => [], findFirst: async () => null },
  workflowFile: { findFirst: async () => null },
  task: { findUnique: async () => null, updateMany: async () => ({ count: 1 }) },
  aIAgentConfig: { findUnique: async () => null },
  knowledgeEntry: { create: async () => ({ id: 1 }) },
};

mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../config', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
  logger: noop,
  createLogger: () => noop,
  getDbProvider: () => 'PostgreSQL',
  getInsensitiveMode: () => ({}),
  getProjectRoot: () => '/nowhere',
}));

let distillPrompt = '';
mock.module('../../utils/ai-client', () => ({
  sendAIMessage: async (input: { messages: { content: string }[] }) => {
    distillPrompt = input.messages[0].content;
    return { content: 'title' };
  },
}));
mock.module('../memory/timeline', () => ({ appendEvent: async () => {} }));

let resumePrompt = '';
const agent = {
  id: 'agent-1',
  execute: async (task: { description: string }) => {
    resumePrompt = task.description;
    return { success: true, output: '', executionTimeMs: 1 };
  },
};
mock.module('./agent-factory', () => ({
  AGENT_TYPES: ['claude-code'],
  isAgentType: () => true,
  narrowAgentType: () => 'claude-code',
  AgentFactory: class {},
  agentFactory: { createAgent: () => agent, removeAgent: async () => true },
}));
mock.module('./execution-file-logger', () => ({
  ExecutionFileLogger: class {
    logExecutionStart() {}
    logWarn() {}
    async flush() {}
  },
}));
mock.module('./orchestrator/execution-helpers', () => ({
  toJsonString: (v: unknown) => JSON.stringify(v),
  createLogChunkManager: () => ({ cleanup: async () => {} }),
  setupQuestionDetectedHandler: () => {},
  setupOutputHandler: () => {},
  determineExecutionStatus: () => 'completed',
  saveExecutionResult: async () => {},
  emitResultEvent: () => {},
  handleExecutionError: async () => {},
  extractIdeaMarkers: () => [],
}));

const { buildLogSummary } = await import('./orchestrator/resume-helpers');
const { resumeInterruptedExecution } = await import('./orchestrator/execution-resume');
const { distillFromExecution } = await import('../memory/distillation');
const { loadRunningAgent } = await import('../assistant/status/status-inquiry');
const { beginCodeChangeSegment } =
  await import('../workflow/code-change-record/code-change-segment');
const { buildCodeChangeRecord } = await import('../workflow/code-change-record/code-change-record');
const { default: logEntryRoutes } =
  await import('../../routes/agents/monitoring/execution-log-entries.routes');
const { taskExecutionLogsRouter } =
  await import('../../routes/agents/monitoring/agent-audit-router');
const { createDefaultDeviationDeps } =
  await import('../../routes/workflow/deviation/deviation-deps');
const { default: timelineRoutes } = await import('../../routes/workflow/phase-timeline.routes');

const get = async (app: { handle: (r: Request) => Promise<Response> }, path: string) =>
  (await app.handle(new Request(`http://localhost${path}`))).json();

beforeEach(() => {
  execution = {
    id: 7,
    sessionId: 20,
    status: 'completed',
    artifacts: null,
    executionTimeMs: null,
    output: '',
    errorMessage: null,
    claudeSessionId: null,
    agentConfigId: null,
    startedAt: new Date(0),
    session: {
      mode: 'workflow-implementer',
      config: {
        task: { id: 5, title: 't', description: null, theme: { workingDirectory: '/work' } },
      },
    },
    gitCommits: [],
  };
});

describe('readers of AgentExecutionLog', () => {
  test('resume excludes tool_usage', async () => {
    // The last 50 are taken after the exclusion.
    const many = Array.from({ length: 51 }, (_, i) => ({ logChunk: `[${i}]`, logType: 'stdout' }));
    const summary = buildLogSummary([...many, { logChunk: MARK, logType: 'tool_usage' }]);
    expect(summary.startsWith('[1]')).toBe(true);
    expect(summary.endsWith('[50]')).toBe(true);

    execution.status = 'interrupted';
    await resumeInterruptedExecution(
      {
        prisma,
        activeExecutions: new Map(),
        activeAgents: new Map(),
        isShuttingDown: false,
        emitEvent: () => {},
      } as never,
      7,
    );
    expect(resumePrompt).toContain('first second');
    expect(resumePrompt).not.toContain(MARK);
  });

  test('distillation excludes tool_usage', async () => {
    await distillFromExecution(7);
    expect(distillPrompt).toContain('first second');
    expect(distillPrompt).not.toContain(MARK);
  });

  test('status inquiry excludes tool_usage', async () => {
    execution.status = 'running';
    const running = await loadRunningAgent(prisma as never, 5);
    expect(running?.chunks.map((c) => c.text)).toEqual(['first ', 'second']);
  });

  test('code change segment excludes tool_usage', async () => {
    const record = buildCodeChangeRecord({
      changedFiles: [],
      incomplete: false,
      open: false,
      logSequence: 5,
      executionTimeMs: null,
    });
    execution.artifacts = JSON.stringify([record]);
    const segment = await beginCodeChangeSegment(prisma as never, 7, false);
    expect(segment.incomplete).toBe(false);
  });

  test('log routes excludes tool_usage', async () => {
    const paged = await get(logEntryRoutes, '/agents/executions/7/logs');
    expect(paged.total).toBe(2);
    expect(paged.logs.map((l: { logChunk: string }) => l.logChunk)).toEqual(['first ', 'second']);

    for (const query of ['', '?executionId=7', '?executionId=7&afterSequence=1']) {
      const body = await get(taskExecutionLogsRouter, `/tasks/5/execution-logs${query}`);
      expect(body.logs.length).toBeGreaterThan(0);
      expect(JSON.stringify(body)).not.toContain(MARK);
    }
  });

  test('deviation log source excludes tool_usage', async () => {
    const source = createDefaultDeviationDeps().logSource(7);
    expect(await source.getBounds()).toEqual({ min: 0, max: 5 });
    expect((await source.getRange(0, 10)).map((r) => r.sequenceNumber)).toEqual([0, 5]);
  });

  test('phase timeline excludes tool_usage', async () => {
    const body = await get(timelineRoutes, '/workflow/tasks/5/phase-timeline');
    expect(body.success).toBe(true);
    expect(body.phases[0].iterations[0].logLineCount).toBe(2);
    expect(JSON.stringify(body)).not.toContain(MARK);
  });
});
