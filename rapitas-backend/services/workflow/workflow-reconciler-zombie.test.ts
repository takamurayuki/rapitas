/**
 * workflow-reconciler-zombie tests — the abandon decision must see a live agent
 * through its execution log, and an abandon must release the task's queue item
 * only when no other session of the task is still working.
 *
 * 2026-11-29: Codex runs do not touch AgentSession.lastActivityAt until they end,
 * so every Codex run longer than 45 minutes was abandoned while it was still
 * writing logs (1554, 1537), and the task's queue item stayed 'running', so the
 * runner never dispatched it again and auto-run sat at 「次に着手」.
 *
 * 2026-12-04: abandoning a session left over from before a restart failed the
 * queue item a newer run of the same task was using, blocking task 1746.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const info = mock((..._args: unknown[]) => {});
const warn = mock((..._args: unknown[]) => {});
const log = { info, warn, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => log,
  logger: log,
  getBackendLogFilePath: () => '',
}));

const NOW = 1_000_000_000_000;
const MIN = 60_000;
const old = new Date(NOW - 50 * MIN);
const recent = new Date(NOW - MIN);

interface Session {
  id: number;
  taskId: number;
  status: string;
  lastActivityAt: Date;
}
interface Execution {
  id: number;
  sessionId: number;
  status: string;
  command: string;
  createdAt: Date;
  heartbeatAt: Date | null;
  logAt: Date | null;
}
interface Item {
  taskId: number;
  status: string;
  errorMessage?: string;
}
interface Where {
  id?: number;
  taskId?: number;
  sessionId?: number | { not: number };
  status?: string | { in: string[] };
  command?: { not: string };
  lastActivityAt?: { lt: Date };
  session?: { config: { taskId: number } };
}

let sessions: Session[] = [];
let executions: Execution[] = [];
let items: Item[] = [];

const statusMatches = (status: string, filter: Where['status']) =>
  filter === undefined ||
  (typeof filter === 'string' ? status === filter : filter.in.includes(status));

const sessionOf = (e: Execution) => sessions.find((s) => s.id === e.sessionId)!;

// NOTE: The fake applies every `where` clause, so dropping a condition from the
// production query changes what a test observes.
function matchesExecution(e: Execution, where: Where): boolean {
  const { sessionId, session, command } = where;
  if (typeof sessionId === 'number' && e.sessionId !== sessionId) return false;
  if (typeof sessionId === 'object' && e.sessionId === sessionId.not) return false;
  if (session && sessionOf(e).taskId !== session.config.taskId) return false;
  if (command && e.command === command.not) return false;
  return statusMatches(e.status, where.status);
}

const db = {
  agentSession: {
    findMany: mock(async (args: unknown) => {
      const { where } = args as { where: Where };
      return sessions
        .filter((s) => statusMatches(s.status, where.status))
        .filter((s) => s.lastActivityAt < where.lastActivityAt!.lt)
        .map((s) => ({
          id: s.id,
          lastActivityAt: s.lastActivityAt,
          config: { taskId: s.taskId },
          agentExecutions: executions.filter((e) => e.sessionId === s.id).slice(-1),
        }));
    }),
    update: mock(async (args: unknown) => {
      const { where, data } = args as { where: Where; data: Partial<Session> };
      Object.assign(sessions.find((s) => s.id === where.id) ?? {}, data);
      return {};
    }),
  },
  agentExecution: {
    findMany: mock(async (args: unknown) => {
      const { where } = args as { where: Where };
      return executions
        .filter((e) => matchesExecution(e, where))
        .map((e) => ({
          createdAt: e.createdAt,
          heartbeatAt: e.heartbeatAt,
          session: { lastActivityAt: sessionOf(e).lastActivityAt },
          executionLogs: e.logAt ? [{ createdAt: e.logAt }] : [],
        }));
    }),
    updateMany: mock(async (args: unknown) => {
      const { where, data } = args as { where: Where; data: Partial<Execution> };
      const hit = executions.filter((e) => matchesExecution(e, where));
      hit.forEach((e) => Object.assign(e, data));
      return { count: hit.length };
    }),
  },
  agentExecutionLog: {
    findFirst: mock(async (args: unknown) => {
      const { where } = args as { where: { executionId: number } };
      const at = executions.find((e) => e.id === where.executionId)?.logAt;
      return at ? { createdAt: at } : null;
    }),
  },
  task: { findUnique: mock(async () => ({ workflowStatus: 'in_progress' })) },
  workflowQueueItem: {
    updateMany: mock(async (args: unknown) => {
      const { where, data } = args as { where: Where; data: Partial<Item> };
      const hit = items.filter(
        (i) => i.taskId === where.taskId && statusMatches(i.status, where.status),
      );
      hit.forEach((i) => Object.assign(i, data));
      return { count: hit.length };
    }),
  },
};

mock.module('../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));

const { STALE_SESSION_MS, abandonZombieSession, healZombieSessions, shouldFinalizeSession } =
  await import('./workflow-reconciler-zombie');

const stale = NOW - STALE_SESSION_MS - 1;
const fresh = NOW - MIN;

function addRun(id: number, over: Partial<Execution> = {}, session: Partial<Session> = {}): void {
  sessions.push({ id, taskId: 1746, status: 'running', lastActivityAt: old, ...session });
  executions.push({
    id: id * 10,
    sessionId: id,
    status: 'running',
    command: 'run',
    createdAt: old,
    heartbeatAt: null,
    logAt: null,
    ...over,
  });
}

const abandon = (taskId: number | undefined = 1746) =>
  abandonZombieSession(db, { sessionId: 1, taskId, nowMs: NOW });

beforeEach(() => {
  sessions = [];
  executions = [];
  items = [{ taskId: 1746, status: 'running' }];
  info.mockClear();
  warn.mockClear();
  for (const delegate of Object.values(db)) {
    for (const fn of Object.values(delegate)) fn.mockClear();
  }
});

describe('shouldFinalizeSession and the execution log', () => {
  test('does not finalize a session whose execution wrote a log line recently', () => {
    expect(shouldFinalizeSession({ lastActivityAtMs: stale, lastLogAtMs: fresh, nowMs: NOW })).toBe(
      false,
    );
  });

  test('finalizes when both the session and the execution log are stale', () => {
    expect(shouldFinalizeSession({ lastActivityAtMs: stale, lastLogAtMs: stale, nowMs: NOW })).toBe(
      true,
    );
  });

  test('without a log time it decides on the session time as before', () => {
    expect(shouldFinalizeSession({ lastActivityAtMs: stale, nowMs: NOW })).toBe(true);
    expect(shouldFinalizeSession({ lastActivityAtMs: fresh, nowMs: NOW })).toBe(false);
  });
});

describe('abandonZombieSession and the queue item', () => {
  beforeEach(() => {
    // The abandoned session's own execution looks fresh: it must not count as a peer.
    addRun(1, { heartbeatAt: recent });
  });

  test('fails the queue item when no other run of the task is alive', async () => {
    expect(await abandon()).toBe(true);
    expect(items[0]).toMatchObject({ status: 'failed', errorMessage: 'reconciler_abandoned' });
    expect(sessions[0].status).toBe('cancelled');
    expect(executions[0].status).toBe('failed');
  });

  test('keeps the queue item when another session has a recently active run', async () => {
    addRun(2, { logAt: recent });
    expect(await abandon()).toBe(true);
    expect(items[0].status).toBe('running');
    expect(sessions.map((s) => s.status)).toEqual(['cancelled', 'running']);
    expect(executions.map((e) => e.status)).toEqual(['failed', 'running']);
    expect(info).toHaveBeenCalledTimes(1);
  });

  test('fails the queue item when the other run is idle for 45 minutes or more', async () => {
    const edge = new Date(NOW - STALE_SESSION_MS);
    addRun(2, { createdAt: edge, heartbeatAt: edge, logAt: edge }, { lastActivityAt: edge });
    addRun(3);
    await abandon();
    expect(items[0].status).toBe('failed');
  });

  test('does not touch the queue or look for peers without a task', async () => {
    addRun(2, { logAt: recent });
    expect(await abandonZombieSession(db, { sessionId: 1, taskId: undefined, nowMs: NOW })).toBe(
      true,
    );
    expect(db.agentExecution.findMany).not.toHaveBeenCalled();
    expect(db.workflowQueueItem.updateMany).not.toHaveBeenCalled();
    expect(sessions[0].status).toBe('cancelled');
    expect(executions[0].status).toBe('failed');
  });

  test('keeps the queue item for a pending run that was just created', async () => {
    addRun(2, { status: 'pending', createdAt: recent });
    await abandon();
    expect(items[0].status).toBe('running');
  });

  test.each([
    ['session activity', {}, { lastActivityAt: recent }],
    ['log line', { logAt: recent }, {}],
    ['heartbeat', { heartbeatAt: recent }, {}],
    ['creation time', { createdAt: recent }, {}],
  ])('keeps the queue item when only the %s is recent', async (_name, execution, session) => {
    addRun(2, execution, session);
    await abandon();
    expect(items[0].status).toBe('running');
  });

  test.each([
    ['a review cost row', { command: 'adversarial-review', createdAt: recent }, {}],
    ['waiting for input', { status: 'waiting_for_input', createdAt: recent }, {}],
    ['a run of another task', { createdAt: recent }, { taskId: 1760 }],
  ])('fails the queue item when the only recent row is %s', async (_name, execution, session) => {
    addRun(2, execution, session);
    await abandon();
    expect(items[0].status).toBe('failed');
  });

  test('changes nothing and warns when the peer lookup fails', async () => {
    db.agentExecution.findMany.mockImplementationOnce(async () => {
      throw new Error('db down');
    });
    expect(await abandon()).toBe(false);
    expect(db.agentSession.update).not.toHaveBeenCalled();
    expect(db.agentExecution.updateMany).not.toHaveBeenCalled();
    expect(db.workflowQueueItem.updateMany).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatchObject({ sessionId: 1, taskId: 1746 });
  });

  test('leaves the session open for the next pass when releasing the item fails', async () => {
    db.workflowQueueItem.updateMany.mockImplementationOnce(async () => {
      throw new Error('db busy');
    });
    expect(await abandon()).toBe(false);
    expect(sessions[0].status).toBe('running');
    expect(executions[0].status).toBe('running');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('keeps the queue item for a peer one millisecond inside the 45 minutes', async () => {
    addRun(2, { logAt: new Date(NOW - STALE_SESSION_MS + 1) });
    await abandon();
    expect(items[0].status).toBe('running');
  });

  test('cleaning the same session twice leaves the same state', async () => {
    await abandon();
    const after = structuredClone({ sessions, items, status: executions.map((e) => e.status) });
    expect(await abandon()).toBe(true);
    expect({ sessions, items, status: executions.map((e) => e.status) }).toEqual(after);
  });
});

describe('healZombieSessions', () => {
  test('keeps the new run’s queue item while clearing sessions left from before a restart', async () => {
    addRun(9174);
    addRun(9178);
    addRun(9185, { createdAt: recent, logAt: recent }, { lastActivityAt: recent });

    expect(await healZombieSessions(NOW)).toBe(2);
    expect(items[0].status).toBe('running');
    expect(sessions.map((s) => s.status)).toEqual(['cancelled', 'cancelled', 'running']);
    expect(executions.map((e) => e.status)).toEqual(['failed', 'failed', 'running']);
  });

  test('does not count a session whose peer lookup failed, and retries it next pass', async () => {
    addRun(9174);
    db.agentExecution.findMany.mockImplementationOnce(async () => {
      throw new Error('db down');
    });

    expect(await healZombieSessions(NOW)).toBe(0);
    expect(items[0].status).toBe('running');
    expect(await healZombieSessions(NOW)).toBe(1);
    expect(items[0].status).toBe('failed');
  });
});
