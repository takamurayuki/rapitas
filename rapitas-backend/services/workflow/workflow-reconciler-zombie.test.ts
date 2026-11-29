/**
 * workflow-reconciler-zombie tests — the abandon decision must see a live agent
 * through its execution log, and an abandon must release the task's queue item.
 *
 * 2026-11-29: Codex runs do not touch AgentSession.lastActivityAt until they end,
 * so every Codex run longer than 45 minutes was abandoned while it was still
 * writing logs (1554, 1537), and the task's queue item stayed 'running', so the
 * runner never dispatched it again and auto-run sat at 「次に着手」.
 */
import { describe, expect, mock, test } from 'bun:test';
import {
  STALE_SESSION_MS,
  abandonZombieSession,
  shouldFinalizeSession,
} from './workflow-reconciler-zombie';

const NOW = 1_000_000_000_000;
const stale = NOW - STALE_SESSION_MS - 1;
const fresh = NOW - 60_000;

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

describe('abandonZombieSession', () => {
  function fakeDb() {
    return {
      agentSession: { update: mock(async () => ({})) },
      agentExecution: { updateMany: mock(async () => ({ count: 1 })) },
      workflowQueueItem: { updateMany: mock(async () => ({ count: 1 })) },
    };
  }

  test("releases the task's running queue item so the runner can dispatch it again", async () => {
    const db = fakeDb();
    await abandonZombieSession(db, { sessionId: 7, taskId: 1537 });
    expect(db.workflowQueueItem.updateMany).toHaveBeenCalledTimes(1);
    const arg = db.workflowQueueItem.updateMany.mock.calls[0][0] as {
      where: { taskId: number; status: string };
      data: { status: string };
    };
    expect(arg.where).toEqual({ taskId: 1537, status: 'running' });
    expect(arg.data.status).toBe('failed');
  });

  test('still finalizes the session and executions, and skips the queue without a task', async () => {
    const db = fakeDb();
    await abandonZombieSession(db, { sessionId: 7, taskId: undefined });
    expect(db.agentSession.update).toHaveBeenCalledTimes(1);
    expect(db.agentExecution.updateMany).toHaveBeenCalledTimes(1);
    expect(db.workflowQueueItem.updateMany).not.toHaveBeenCalled();
  });
});
