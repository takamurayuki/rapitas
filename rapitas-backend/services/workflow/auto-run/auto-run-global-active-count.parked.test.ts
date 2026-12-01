/**
 * auto-run-global-active-count.parked.test
 *
 * Task 1600: on 2026-11-28 the parked 1590's `queued` item counted toward the
 * global limit (2), so a free second slot never received a task. A parked item
 * gave its slot back and must not be counted; an unparked queued item still is.
 */
import { describe, expect, it } from 'bun:test';
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { getGlobalAutoRunActiveCount } from './auto-run-global-active-count';
import { selectNextTask } from './auto-run-selection';
import { buildParkResult, PARK_RESULT_PREFIX } from './parallel/parked-mark';

type Item = { taskId?: number; themeId: number | null; status: string; result?: string | null };
const PARKED = buildParkResult({
  kind: 'recheck',
  peerTaskIds: [7],
  peerPrNumbers: [],
  files: [],
  since: '2026-11-28T11:00:00.000Z',
  until: null,
  reason: 'test',
});

type Where = {
  themeId?: { not: null } | { notIn: number[] };
  status?: string | { in: string[] };
  result?: { startsWith: string };
  OR?: Where[];
};

function matches(i: Item, w: Where): boolean {
  if (w.status !== undefined) {
    const ok =
      typeof w.status === 'string' ? i.status === w.status : w.status.in.includes(i.status);
    if (!ok) return false;
  }
  if (w.themeId && 'not' in w.themeId && i.themeId === null) return false;
  if (w.themeId && 'notIn' in w.themeId && w.themeId.notIn.includes(i.themeId as number)) {
    return false;
  }
  if (w.result && !(i.result ?? '').startsWith(w.result.startsWith)) return false;
  if (w.OR && !w.OR.some((c) => matches(i, c))) return false;
  return true;
}

function fakePrisma(items: Item[], limit = 2): PrismaClient {
  return {
    themeAutoRun: { findMany: async () => [] },
    workflowQueueItem: {
      findMany: async ({ where }: { where: Where }) => items.filter((i) => matches(i, where)),
      count: async ({ where }: { where: Where }) => items.filter((i) => matches(i, where)).length,
    },
    agentExecution: { findMany: async () => [] },
    userSettings: {
      findFirst: async () => ({ workflowDisabledGlobally: false, autoRunMaxConcurrency: limit }),
    },
    task: {
      findMany: async () => [
        {
          id: 20,
          status: 'todo',
          workflowStatus: null,
          priority: 'medium',
          createdAt: new Date('2026-11-28T00:00:00Z'),
          complexityScore: null,
        },
      ],
    },
  } as unknown as PrismaClient;
}

describe('getGlobalAutoRunActiveCount — parked items', () => {
  it('the prefix matches what buildParkResult writes', () => {
    expect(PARKED.startsWith(PARK_RESULT_PREFIX)).toBe(true);
  });

  it('a parked queued item is not counted; running and unparked queued items are', async () => {
    const prisma = fakePrisma([
      { themeId: 1, status: 'running', result: null },
      { taskId: 99, themeId: 1, status: 'queued', result: PARKED },
      { themeId: 2, status: 'queued', result: null },
    ]);
    expect(await getGlobalAutoRunActiveCount(prisma)).toBe(2);
  });

  it('with the limit at 2, a parked item no longer keeps the next task from being selected', async () => {
    const prisma = fakePrisma([
      { themeId: 1, status: 'running', result: null },
      { taskId: 99, themeId: 1, status: 'queued', result: PARKED },
    ]);
    const active = await getGlobalAutoRunActiveCount(prisma);
    expect(active).toBe(1);
    const result = await selectNextTask(prisma, 1, 'priority', [], active);
    expect(result).toMatchObject({ found: true, taskId: 20 });
  });
});
