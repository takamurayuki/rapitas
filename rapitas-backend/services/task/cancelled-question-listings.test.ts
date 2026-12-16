/**
 * Cancelled-question listings test
 *
 * Proves that the readers of "waiting on a question" (delegation, shadow pass, human-wait
 * metric, self-incident watcher) skip cancelled/done rows, and that cancelling through
 * writeTaskStatusUpdate drops the task from the inbox listing. Not a test of the repair job.
 */
import { describe, expect, mock, test } from 'bun:test';
import type { PrismaClient } from '../../generated/prisma-postgres';
import { fakeQuestionDb } from './cancelled-question-fake-db.test-support';

type Row = { id: number; status: string; workflowStatus: string | null; parentId: null };
type Where = {
  workflowStatus?: string;
  status?: string | { notIn?: string[] };
  parentId?: null;
};

let rows: Row[] = [];
const served: number[][] = [];

/** Evaluates only the where-keys the four readers use, so a missing status filter shows up. */
const findMany = async (args: { where?: Where }) => {
  const w = args.where ?? {};
  if (w.workflowStatus !== 'awaiting_question') return [];
  const hit = rows.filter((r) => {
    if (r.workflowStatus !== w.workflowStatus) return false;
    if (typeof w.status === 'object' && w.status.notIn?.includes(r.status)) return false;
    if (typeof w.status === 'string' && r.status !== w.status) return false;
    return true;
  });
  served.push(hit.map((r) => r.id));
  return hit.map((r) => ({
    ...r,
    themeId: null,
    updatedAt: new Date(0),
    autoRunExcluded: false,
    title: 't',
  }));
};

const empty = { findMany: async () => [], findFirst: async () => null };
const noopLogger = { info() {}, warn() {}, error() {}, debug() {}, child: () => noopLogger };
mock.module('../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger: noopLogger,
  createLogger: () => noopLogger,
}));
mock.module('../../config/database', () => ({
  prisma: new Proxy(
    { task: { findMany, findUnique: async () => null } } as Record<string, unknown>,
    { get: (t, k: string) => t[k] ?? empty },
  ),
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../memory/concern-backlog-service', () => ({ submitConcern: async () => 1 }));
const notifyMock = mock(async (_i: unknown) => ({ id: 1 }));
mock.module('../communication/notification-service', () => ({
  notifyIntakeQuestionPending: notifyMock,
}));
mock.module('../workflow/auto-run/theme-auto-run-service', () => ({}));
mock.module('../notes/deliverables/deliverable-completion', () => ({
  completionRecordBatchOps: () => [],
  completeWithRecord: async () => {},
  onTaskCompleted: () => {},
}));

// The pass only reads waiting tasks when a kind is active; pin one active kind so the read runs.
const policy = await import('../supervision/delegation/delegation-policy');
mock.module('../supervision/delegation/delegation-policy', () => ({
  ...policy,
  reconcileDelegationStates: async () =>
    new Map([['criteria_adoption', { id: 1, state: { state: 'active', baseline: { bad: 0 } } }]]),
}));

const { loadHumanWait } = await import('../reporting/watch-metrics/watch-metrics-db');
const { runSelfIncidentWatch } = await import('../workflow/self-incident-watcher');
const { runShadowPass } = await import('../supervision/shadow/shadow-scheduler');
const { runDelegationPass } = await import('../supervision/delegation/delegation-pass');
const { writeTaskStatusUpdate } = await import('./task-status-write');
const { createPrismaInboxStore } = await import('../supervision/decision-inbox-prisma-store');

const db = new Proxy({ task: { findMany } } as Record<string, unknown>, {
  get: (t, k: string) =>
    t[k] ?? { ...empty, create: async () => ({}), updateMany: async () => ({ count: 0 }) },
}) as never;
// Each watcher pass must come later than the previous one or it is rate-limited away.
let clock = Date.now();
const readers: [string, () => Promise<unknown>][] = [
  [
    'delegation',
    () =>
      runDelegationPass(db, {
        env: { RAPITAS_RAPI_DELEGATION_KINDS: 'criteria_adoption' },
        applyAnswer: async () => ({}) as never,
      }),
  ],
  ['shadow', () => runShadowPass(db)],
  ['metrics', () => loadHumanWait(new Date())],
  ['watcher', () => runSelfIncidentWatch((clock += 3 * 86_400_000))],
];
const row = (id: number, status: string): Row => ({
  id,
  status,
  workflowStatus: 'awaiting_question',
  parentId: null,
});

describe('readers of awaiting_question rows', () => {
  for (const [name, run] of readers) {
    test(`${name}: does not pick cancelled awaiting_question rows`, async () => {
      rows = [row(1, 'cancelled')];
      served.length = 0;
      await run();
      expect(served.flat()).not.toContain(1);
      expect(notifyMock).not.toHaveBeenCalled();
    });

    test(`${name}: does not pick done awaiting_question rows`, async () => {
      rows = [row(2, 'done')];
      served.length = 0;
      await run();
      expect(served.flat()).not.toContain(2);
    });

    test(`${name}: still picks live awaiting_question rows`, async () => {
      rows = [row(3, 'in-progress')];
      served.length = 0;
      await run();
      expect(served.flat()).toContain(3);
    });
  }
});

describe('cancelling through writeTaskStatusUpdate', () => {
  test('findAwaitingQuestions excludes just-cancelled task', async () => {
    const tasks = [{ id: 1, status: 'in-progress', workflowStatus: 'awaiting_question' }];
    const fake = fakeQuestionDb(tasks, [1]);
    const completion = { completing: false, completionAt: new Date(0), workspaceId: null };
    await writeTaskStatusUpdate(
      fake.db as unknown as PrismaClient,
      1,
      { where: { id: 1 }, data: { status: 'cancelled' } },
      'cancelled',
      completion,
    );
    const inbox = createPrismaInboxStore({
      task: {
        findMany: async (a: { where: { status: { notIn: string[] }; workflowStatus: string } }) =>
          tasks
            .filter(
              (t) =>
                t.workflowStatus === a.where.workflowStatus &&
                !a.where.status.notIn.includes(t.status),
            )
            .map((t) => ({ id: t.id, title: 't' })),
      },
      workflowFile: { findMany: async () => [] },
    } as never);
    expect(await inbox.findAwaitingQuestions()).toEqual([]);
  });
});
