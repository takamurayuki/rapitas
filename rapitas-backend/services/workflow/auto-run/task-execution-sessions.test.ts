/**
 * task-execution-sessions.test
 *
 * The hang-backstop reads of a task's executions must find them through the
 * sessionId index. The `session: { config: { taskId } }` relation filter
 * becomes a LEFT JOIN that SQLite drives from AgentExecution, so with any
 * AgentExecution predicate or ORDER BY it scanned the table (~1 s each, up to
 * three per tick for a task past the 45-minute wall, 2026-12-07).
 */
import { describe, expect, test } from 'bun:test';
import { hasAnyExecution } from './auto-run-execution-presence';
import { resolveProgressTenureStart } from './resume-tenure';
import { isAwaitingUserAnswer } from './auto-run-liveness';
import { taskExecutionFilter } from './task-execution-sessions';

type Where = Record<string, unknown>;

/** A client whose task 7 owns sessions 11 and 12; records every execution where clause. */
function recordingPrisma(sessionIds: number[] = [11, 12]) {
  const wheres: Where[] = [];
  const prisma = {
    developerModeConfig: {
      findUnique: async () => ({ agentSessions: sessionIds.map((id) => ({ id })) }),
    },
    agentExecution: {
      findFirst: async ({ where }: { where: Where }) => {
        wheres.push(where);
        return null;
      },
    },
    workflowTransition: { findFirst: async () => null },
    task: { findUnique: async () => ({ workflowStatus: 'in_progress' }) },
  };
  return { prisma: prisma as never, wheres };
}

const READS: Array<[string, (p: never) => Promise<unknown>]> = [
  ['hasAnyExecution', (p) => hasAnyExecution(p, 7, new Date(0))],
  ['resolveProgressTenureStart', (p) => resolveProgressTenureStart(p, 7, 0)],
  ['isAwaitingUserAnswer', (p) => isAwaitingUserAnswer(p, 7)],
];

describe('hang-backstop execution reads go through the sessionId index', () => {
  test.each(READS)('%s filters by the task’s session ids, not the relation', async (_n, read) => {
    const { prisma, wheres } = recordingPrisma();
    await read(prisma);
    expect(wheres.length).toBe(1);
    expect(wheres[0].sessionId).toEqual({ in: [11, 12] });
    expect(wheres[0].session).toBeUndefined();
  });

  test.each(READS)('%s reads no executions when the task has no session', async (_n, read) => {
    const { prisma, wheres } = recordingPrisma([]);
    await read(prisma);
    expect(wheres.length).toBe(0);
  });
});

describe('taskExecutionFilter', () => {
  test('a client without the config model (older test doubles) keeps the relation filter', async () => {
    expect(await taskExecutionFilter({} as never, 7)).toEqual({
      session: { config: { taskId: 7 } },
    });
  });
});
