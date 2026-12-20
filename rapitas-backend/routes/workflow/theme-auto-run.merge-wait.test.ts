/**
 * theme-auto-run.merge-wait.test
 *
 * GET /themes/:id/auto-run also lists the tasks that wait for CI through the HTTP save path, and
 * the ones whose merge is held because auto-run is off (task 2074). Lookups run on a fake database.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const UPDATED_AT = new Date('2026-12-20T00:00:00.000Z');
const PASSED = 'verify_passed_awaiting_ci';
const HELD = 'auto_merge_held';

interface Row {
  cause: string;
  metadata?: string;
}
const hold = (reason: string): Row => ({ cause: HELD, metadata: JSON.stringify({ reason }) });

let rows: Record<number, Row[]> = {};
const autoRunState: {
  enabled: boolean;
  status: string;
  currentTaskId: number | null;
  companionTasksJson: string | null;
} = { enabled: false, status: 'idle', currentTaskId: null, companionTasksJson: null };

const db = {
  task: {
    count: async () => 0,
    findUnique: async ({ where }: { where: { id: number } }) => ({
      id: where.id,
      title: `task ${where.id}`,
      status: 'in-progress',
      workflowStatus: 'verify_done',
      haltReason: null,
      themeId: 18,
    }),
    findMany: async ({ where }: { where: { themeId?: number; workflowStatus?: string } }) =>
      where.themeId === undefined || where.workflowStatus !== 'verify_done'
        ? []
        : Object.keys(rows).map((id) => ({
            id: Number(id),
            title: `task ${id}`,
            updatedAt: UPDATED_AT,
          })),
  },
  themeAutoRun: { findFirst: async () => autoRunState },
  workflowTransition: {
    findFirst: async ({
      where,
    }: {
      where: { taskId: number; NOT?: { cause: { in: string[] } } };
    }) =>
      [...(rows[where.taskId] ?? [])]
        .reverse()
        .find((r) => !where.NOT?.cause.in.includes(r.cause)) ?? null,
  },
};
const noopLog = () => ({ info() {}, warn() {}, error() {}, debug() {} });
mock.module('../../config', () => ({ prisma: db }));
mock.module('../../config/logger', () => ({ createLogger: noopLog }));
mock.module('../../services/observability', () => ({ logCycleEvent() {} }));
mock.module('../../services/workflow/auto-run/theme-auto-run-scheduler', () => ({
  ThemeAutoRunScheduler: { getInstance: () => ({ start() {} }) },
}));
mock.module('../../services/workflow/auto-run/theme-auto-run-service', () => ({
  getOrCreateAutoRun: async () => autoRunState,
  startAutoRun: async () => autoRunState,
  pauseAutoRun: async () => autoRunState,
  stopAutoRun: async () => autoRunState,
  toPublicAutoRunState: (s: unknown) => s,
}));
mock.module('../../services/workflow/auto-run/auto-run-rework-summary', () => ({
  loadReworkSummary: async () => null,
  summarizeRework: () => null,
}));

const { themeAutoRunRoutes } = await import('./theme-auto-run');

async function getAwaitingCi() {
  const response = await themeAutoRunRoutes.handle(
    new Request('http://localhost/themes/18/auto-run', { method: 'GET' }),
  );
  const body = (await response.json()) as {
    awaitingCi: Array<{ taskId: number; cause: string; autoRunOff?: boolean }>;
  };
  expect(response.status).toBe(200);
  return body.awaitingCi;
}

beforeEach(() => {
  rows = {};
  Object.assign(autoRunState, {
    enabled: false,
    status: 'idle',
    currentTaskId: null,
    companionTasksJson: null,
  });
});

describe('GET /themes/:id/auto-run — merge waits', () => {
  test('lists scene 2 and scene 3 in awaitingCi', async () => {
    rows = { 7: [{ cause: PASSED }], 8: [{ cause: PASSED }, hold('auto_run_off:disabled')] };

    expect(await getAwaitingCi()).toEqual([
      {
        taskId: 7,
        title: 'task 7',
        cause: PASSED,
        since: UPDATED_AT.toISOString(),
      },
      {
        taskId: 8,
        title: 'task 8',
        cause: HELD,
        since: UPDATED_AT.toISOString(),
        autoRunOff: true,
      },
    ] as never);
  });

  test('leaves scene 4 as before', async () => {
    rows = { 7: [{ cause: PASSED }, hold('review_hold')] };
    expect(await getAwaitingCi()).toEqual([]);
  });

  test.each(['paused', 'stopping'])('keeps the head task listed while %s', async (status) => {
    rows = { 7: [{ cause: PASSED }, hold(`auto_run_off:${status}`)] };
    Object.assign(autoRunState, { enabled: true, status, currentTaskId: 7 });

    expect((await getAwaitingCi()).map((e) => [e.taskId, e.autoRunOff])).toEqual([[7, true]]);
  });

  test('keeps leaving out the head task while running', async () => {
    rows = { 7: [{ cause: PASSED }], 8: [{ cause: PASSED }] };
    Object.assign(autoRunState, { enabled: true, status: 'running', currentTaskId: 7 });

    expect((await getAwaitingCi()).map((e) => e.taskId)).toEqual([8]);
  });
});
